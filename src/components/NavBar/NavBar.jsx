import React, { useCallback, useRef, useState } from 'react'
import { useDispatch, useSelector, useStore } from 'react-redux'
import { useLocation, useNavigate } from 'react-router-dom'
import { Navbar } from '../design-system/Navbar'
import { Button } from '../design-system/Button'
import { ErrorState } from '../design-system/States'
import { endSession } from '../../features/api/apiSlice'
import {
	authApi,
	selectCurrentUser,
	useGetUserQuery,
	useLogoutSessionMutation,
} from '../../features/auth/authSlice'
import { refreshCsrfToken } from '../../features/csrf/csrfSlice'
import {
	selectAccountStatus,
	selectSessionEpoch,
	useSessionGuard,
} from '../../features/session/sessionSlice'
import { revalidateSession } from '../../features/session/sessionSync'
import { extractApiErrors, extractErrorMessage } from '../../util/extractApiError'

const NavBar = () => {
	const currentUser = useSelector(selectCurrentUser)
	const { pathname } = useLocation()

	const dispatch = useDispatch()
	const store = useStore()
	const navigate = useNavigate()

	// Auth-state revalidation (persisted state vs. the live Rails session)
	// happens once at app bootstrap, in App.jsx — not here. NavBar only
	// renders whatever `currentUser` currently is; it doesn't own
	// verifying it. See App.jsx for the /me reconciliation logic.
	//
	// Shares that same app-mount query's cache entry (see ProtectedRoute)
	// so nav doesn't flash logged-out links before the initial check
	// resolves (ai/auth-migration-plan.md PR 4).
	const { isLoading, isUninitialized } = useGetUserQuery()
	const status = isUninitialized || isLoading ? 'checking' : currentUser ? 'loggedIn' : 'loggedOut'
	const [logoutSession] = useLogoutSessionMutation()

	// Surfaces a confirmed logout failure (see handleLogOut below) instead
	// of silently pretending the session ended — fix/logout-csrf-reliability.
	const [logoutError, setLogoutError] = useState(null)
	// Guards against overlapping runs (e.g. an impatient double-click)
	// racing each other through the retry/confirm sequence below. A ref,
	// not state — this must be readable synchronously on the very next
	// call, not after a re-render.
	const loggingOutRef = useRef(false)
	const beginGuard = useSessionGuard()

	// Only called once the server side is actually confirmed ended (a
	// successful DELETE /logout, or a fresh /me 401 — see handleLogOut).
	//
	// endSession (apiSlice.js) clears the account, resets the whole API
	// cache (so no draft or editor data survives the logout), refreshes the
	// CSRF token — reset_session rotated it — and notifies other tabs, in
	// that order (§3.2 item 1). It is a no-op if the session was already
	// ended for this transition (e.g. by the /me 401 itself).
	//
	// epochAtStart: if another authentication transition happened while
	// this logout was in flight (a login in another tab, which shares the
	// cookie), this tab's view is already out of date and ending the
	// session locally could contradict the server. Reconcile with the
	// backend instead of assuming.
	const finishAsLoggedOut = useCallback(
		(epochAtStart) => {
			const state = store.getState()
			const alreadyEnded = !selectCurrentUser(state) && selectAccountStatus(state) === 'anonymous'
			if (!alreadyEnded && selectSessionEpoch(state) !== epochAtStart) {
				// The server confirmed this logout, so this tab originated a
				// transition: other tabs must reconcile too.
				dispatch(revalidateSession({ broadcast: true }))
			} else {
				dispatch(endSession())
			}
			navigate('/login')
		},
		[dispatch, navigate, store]
	)

	// Attempts the server-side logout, with exactly one retry after a
	// fresh CSRF token, but ONLY when the rejection is actually the known
	// stale-per-tab-token race (confirmed via
	// Backend/.../spec/requests/session_login_signup_logout_spec.rb:
	// login/signup/logout in any tab rotates the shared session's CSRF
	// secret, so another already-open tab's in-memory token goes stale —
	// a fresh token is the only thing that can fix this specific cause).
	// Resolves on confirmed success; rethrows the last real error
	// otherwise, for the caller to decide what "not confirmed" means.
	//
	// isCurrent: the retry is only for the session this logout was started
	// for. The cookie is shared, so if any authentication transition has
	// happened since (a login in another tab, a session expiry), a retried
	// DELETE /logout would end the NEWER session: give up instead (the
	// caller treats it as superseded).
	const attemptServerLogout = useCallback(
		async (isCurrent) => {
			try {
				await logoutSession().unwrap()
				return
			} catch (error) {
				if (!isCurrent() || !extractApiErrors(error)?.some((e) => e.code === 'csrf_invalid')) {
					throw error
				}
				await refreshCsrfToken(dispatch)
				if (!isCurrent()) throw error
				await logoutSession().unwrap()
			}
		},
		[dispatch, logoutSession]
	)

	// This logout was overtaken by another authentication transition before
	// the server confirmed it. The tab already follows the newer session
	// (whatever changed the epoch is reconciling it), so this attempt
	// neither ends that session nor reports a failure about the old one.
	// Only a session already confirmed ended needs the usual redirect.
	const settleSupersededLogout = useCallback(() => {
		const state = store.getState()
		if (!selectCurrentUser(state) && selectAccountStatus(state) === 'anonymous') navigate('/login')
	}, [navigate, store])

	const handleLogOut = useCallback(async () => {
		if (loggingOutRef.current) return
		loggingOutRef.current = true
		setLogoutError(null)
		const epochAtStart = selectSessionEpoch(store.getState())
		const isCurrent = beginGuard()

		try {
			await attemptServerLogout(isCurrent)
			finishAsLoggedOut(epochAtStart)
		} catch (lastError) {
			if (!isCurrent()) {
				settleSupersededLogout()
				return
			}
			// Our own attempt(s) didn't confirm success. Before showing an
			// error, check whether the session is actually already dead for
			// an unrelated reason (e.g. it had already expired, or another
			// tab logged it out independently) via a forced, non-cached /me
			// check — only a fresh network response counts as confirmation
			// either way.
			//
			// subscribe: false — a one-off check, not a live subscription;
			// App.jsx/ProtectedRoute.jsx/AuthGate.jsx already hold the real
			// long-lived subscriptions to this same cache entry.
			//
			// Decided from session state, not from whether unwrap() threw:
			// the session base query applies a /me 401 itself (ending the
			// session and resetting the cache), after which RTK 1.9.7's
			// query unwrap() resolves from the now-empty cache — undefined,
			// no throw (FE-1 review finding).
			let meError = null
			try {
				await dispatch(
					authApi.endpoints.getUser.initiate(undefined, { forceRefetch: true, subscribe: false })
				).unwrap()
			} catch (error) {
				meError = error
			}
			//
			// Only a server-confirmed absence of a session counts: a /me 401,
			// which the session base query turns into an 'anonymous' account.
			// A missing account alone does not — it is also what a tab looks
			// like while it re-checks the session after another tab's change
			// ('hydrating'), or after that check failed ('unconfirmed').
			if (selectAccountStatus(store.getState()) === 'anonymous' || meError?.status === 401) {
				// No live session after all — already logged out server-side.
				finishAsLoggedOut(epochAtStart)
			} else if (!isCurrent()) {
				// Another transition overtook the check (its /me was obsolete).
				settleSupersededLogout()
			} else {
				// /me still succeeds (or couldn't be checked) — a session may
				// genuinely still be live. Do not represent logout as
				// successful.
				console.error('Failed to end session on the server:', lastError)
				setLogoutError(extractErrorMessage(lastError))
			}
		} finally {
			loggingOutRef.current = false
		}
	}, [attemptServerLogout, beginGuard, dispatch, finishAsLoggedOut, settleSupersededLogout, store])

	return (
		<>
			<Navbar status={status} user={currentUser ?? undefined} currentPath={pathname} onLogout={handleLogOut} />
			{logoutError && (
				<div className="mx-auto max-w-wide px-5 pt-4 md:px-8 lg:px-12">
					<ErrorState
						title="We couldn’t log you out"
						description={logoutError}
						action={
							<Button variant="outline" size="sm" onClick={handleLogOut}>
								Try again
							</Button>
						}
					/>
				</div>
			)}
		</>
	)
}

export default React.memo(NavBar)
