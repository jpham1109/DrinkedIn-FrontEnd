import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react'
import { batch } from 'react-redux'
import {
	STALE_SESSION,
	accountAnonymous,
	accountConfirmed,
	accountSwitched,
	accountUnconfirmed,
	selectAccountStatus,
	selectSessionEpoch,
	sessionBegan,
	sessionEnded,
} from '../session/sessionSlice'
import { broadcastSessionChange } from '../session/sessionSignal'

const rawBaseQuery = fetchBaseQuery({
	baseUrl: `${process.env.REACT_APP_BACKEND_URL}`,
	// credentials: 'include' applies to every request through this base
	// query, including GET /csrf_token itself — required so the browser
	// actually stores the Set-Cookie session that endpoint establishes
	// (ai/auth-migration-plan.md PR 2, item 7). fetch's default credentials
	// mode is 'same-origin', which would silently drop cookies on a
	// cross-origin dev/prod split without this.
	credentials: 'include',
	prepareHeaders: (headers, { getState }) => {
		// Authorization: Bearer removed here (PR 3) — every mutating
		// request has carried both a session cookie (where one exists)
		// and a valid CSRF token since PR 2, so current_user resolution
		// has already been resolving via session, not bearer, for any
		// authenticated request the whole time this header was still
		// being sent. Removing it doesn't change which credential path
		// wins; it just stops sending a header nothing needs anymore.
		// Bearer auth itself is NOT removed from the backend — it remains
		// the reserved path for the future mobile client
		// (ai/auth-migration-plan.md, ai/auth-design.md).

		// Attached globally (not scoped to login/signup) so this holds
		// regardless of eventual production frontend/API topology — see
		// ai/auth-migration-plan.md PR 2's "Sequencing correction" for why
		// narrower scoping was rejected. Harmless on safe GETs too; Rails
		// only checks this header on non-safe HTTP methods.
		const csrfToken = getState().csrf.token
		if (csrfToken) {
			headers.set('X-CSRF-Token', csrfToken)
		}

		return headers
	},
})

// Unwraps the { data: ... } envelope produced by the Rails ApiResponses concern.
// Uses hasOwnProperty so that a falsey data payload (null, 0, false) still unwraps correctly.
// Preserves the envelope's meta field as result.meta.apiMeta for future pagination consumers.
// Endpoints backed by controllers not yet migrated pass through unchanged.
const envelopeBaseQuery = async (args, api, extraOptions) => {
	const result = await rawBaseQuery(args, api, extraOptions)

	if (result.error) return result

	if (result.data !== null && typeof result.data === 'object' && Object.prototype.hasOwnProperty.call(result.data, 'data')) {
		return {
			...result,
			data: result.data.data,
			meta: {
				...result.meta,
				apiMeta: result.data.meta ?? null,
			},
		}
	}

	return result
}

// Login, signup and logout ARE the transitions. Their responses are always
// delivered to their own handler, which then starts the new epoch itself;
// a failed login (401) is a credentials error for the form, never a
// session expiry.
const AUTH_TRANSITION_ENDPOINTS = new Set(['loginUser', 'signupUser', 'logoutSession'])

// Session-aware base query (ai/editorial-controls-plan.md §3.2 items 4-6;
// FE-1). One place decides, for every response:
//  - obsolete (issued under an earlier session epoch): returned as a
//    STALE_SESSION error, so no data reaches any .then/unwrap caller and no
//    stale 401 can end the newer session. RTK 1.9.7 already keeps pre-reset
//    responses out of the cache (buildSlice.ts requestId check); this
//    covers the side effects the cache check can't.
//  - GET /me: applies the authoritative account (reconcileAccount).
//  - a 401 on any other request while an account is stored: the current
//    session has expired; end it once (endSession bumps the epoch, so any
//    further 401 from that session is obsolete).
const sessionBaseQuery = async (args, api, extraOptions) => {
	// Read before any await: fetchBaseQuery's prepareHeaders reads the CSRF
	// token in this same synchronous tick, so the epoch and the credentials
	// a request carries always belong together.
	const epoch = selectSessionEpoch(api.getState())
	const result = await envelopeBaseQuery(args, api, extraOptions)

	if (AUTH_TRANSITION_ENDPOINTS.has(api.endpoint)) return result

	const state = api.getState()
	if (selectSessionEpoch(state) !== epoch) {
		return { error: { status: STALE_SESSION }, meta: result.meta }
	}

	if (api.endpoint === 'getUser') {
		reconcileAccount(result, api)
	} else if (result.error?.status === 401 && state.auth?.user) {
		api.dispatch(endSession())
	}

	return result
}

// Resolvers waiting for "the account has settled" (hydrateAccount). Every
// GET /me response for the current epoch passes through reconcileAccount,
// and every epoch change goes through beginSession/endSession, so those are
// the only places that need to release them.
let accountSettledWaiters = []
function notifyAccountSettled() {
	const waiters = accountSettledWaiters
	accountSettledWaiters = []
	waiters.forEach((resolve) => resolve())
}

// GET /me for the current epoch. Dispatched from inside the base query,
// i.e. before the query's own fulfilled action, so no component ever sees a
// settled /me alongside an account that hasn't been applied yet.
function reconcileAccount(result, api) {
	applyAccountResult(result, api)
	notifyAccountSettled()
}

function applyAccountResult(result, { dispatch, getState }) {
	const state = getState()
	const stored = state.auth?.user

	// An account must at least carry its id; anything else is unusable.
	if (!result.error && result.data && typeof result.data === 'object' && result.data.id != null) {
		const account = result.data
		// Same id and the same effective role: nothing authorization-
		// dependent changed. `=== true` so an account representation without
		// the editor field (editor undefined) doesn't count as a role change.
		const authorizationChanged =
			Boolean(stored) &&
			(stored.id !== account.id || (stored.editor === true) !== (account.editor === true))
		if (authorizationChanged) {
			// §3.2 item 6: data cached under the previous identity or role
			// must not stay visible while queries revalidate, and anything
			// still in flight for the previous account is obsolete (new epoch).
			batch(() => {
				dispatch(accountSwitched(account))
				dispatch(apiSlice.util.resetApiState())
			})
		} else {
			dispatch(accountConfirmed(account))
		}
		return
	}

	if (result.error?.status === 401) {
		// With an account stored this is a confirmed expiry (or a provisional
		// login/signup account whose session is already gone): end it once.
		// Without one (e.g. every anonymous page load, FE-1.1), the
		// visitor is simply anonymous: no reset, so an anonymous page load
		// can't loop (§3.2 item 2).
		if (stored) dispatch(endSession())
		else dispatch(accountAnonymous())
		return
	}

	// Server error, network failure, or an unusable body: the account is
	// not confirmed, and must not be left "checking" forever.
	const status = selectAccountStatus(state)
	if (status === 'unknown' || status === 'hydrating') dispatch(accountUnconfirmed())
}

export const apiSlice = createApi({
	baseQuery: sessionBaseQuery,
	tagTypes: ['Cocktail', 'Like', 'User', 'Follow', 'Category'],
	endpoints: () => ({}),
})

// ---- Session transitions -------------------------------------------------
// Every epoch change goes through beginSession or endSession, which reset
// the API cache in the same batch. The cache is only protected from
// obsolete responses because an epoch bump is always paired with a reset.
//
// resetApiState removes every cached query (including draft-bearing editor
// data) rather than marking it stale. Mounted useQuery hooks re-subscribe
// and refetch on their own; every screen that reads cocktail or category
// data owns its own subscription, so none depends on the startup prefetch
// in index.js surviving a reset.

// A login, signup or cross-tab change: start a new epoch with `user` as the
// provisional, non-actionable account (null to clear it). `broadcast` is
// true only where the transition originates (login and signup), never for
// a change received from another tab.
//
// Login and signup must have refreshed the CSRF token BEFORE calling this.
// The reset makes every mounted query refetch at once, and Rails' cookie
// session store re-sends the session cookie on every response that loaded
// the session (rack session/abstract/id.rb commit_session?). A request that
// started before the new session's CSRF secret existed would write back a
// cookie without it, invalidating the token just fetched — in this tab and,
// via the notification, in others. With the secret in place first, every
// later response carries it.
export const beginSession =
	({ user = null, broadcast = false } = {}) =>
	(dispatch, getState) => {
		batch(() => {
			dispatch(sessionBegan({ user }))
			dispatch(apiSlice.util.resetApiState())
		})
		notifyAccountSettled() // any pending hydration is now superseded
		if (broadcast) broadcastSessionChange(selectSessionEpoch(getState()))
	}

// Logout, or a confirmed expiry. No-op when already ended, so the logout
// handler and the base query can both call it for the same transition.
// Resets, then refreshes the CSRF token (the session that token belonged to
// is gone; §3.2 item 1 order), then notifies other tabs.
export const endSession = () => (dispatch, getState) => {
	const state = getState()
	if (!state.auth?.user && selectAccountStatus(state) === 'anonymous') return false

	batch(() => {
		dispatch(sessionEnded())
		dispatch(apiSlice.util.resetApiState())
	})
	notifyAccountSettled() // any pending hydration is now superseded

	// csrfSlice injects this endpoint and stores the token from its
	// fulfilled action; referenced at call time to avoid an import cycle.
	const fetchCsrfToken = apiSlice.endpoints.fetchCsrfToken
	if (fetchCsrfToken) {
		dispatch(fetchCsrfToken.initiate(undefined, { track: false }))
			.unwrap()
			.catch((error) => {
				// Non-fatal: login and signup refresh before submitting.
				console.error('Failed to refresh CSRF token after the session ended:', error)
			})
	}

	broadcastSessionChange(selectSessionEpoch(getState()))
	return true
}

// Fetch the authoritative account for the current epoch. A genuinely new
// GET /me: called right after beginSession's reset, so the cache entry is
// empty and forceRefetch can't join an older in-flight request (RTK 1.9.7
// skips a forced refetch while one is pending). Subscribed (never
// subscribe:false) so the entry exists and the app's useGetUserQuery hooks
// join this same request rather than firing their own.
//
// The result is read from session state, not from the promise: in RTK
// 1.9.7 a query's unwrap() resolves with whatever the cache holds when it
// settles, which after a reset can be undefined or another session's data.
// It also doesn't wait on the request promise alone: RTK 1.9.7 doesn't
// clear its in-flight request registry on reset (buildInitiate.ts:363,
// 420-430), so that promise also waits for any obsolete /me from before the
// reset. It settles as soon as this epoch's account is applied (or the
// epoch changes), whichever comes first.
// Resolves to 'confirmed' | 'anonymous' | 'unconfirmed' | 'superseded'.
export const hydrateAccount = () => async (dispatch, getState) => {
	const epoch = selectSessionEpoch(getState())
	const settled = new Promise((resolve) => accountSettledWaiters.push(resolve))
	const request = dispatch(apiSlice.endpoints.getUser.initiate(undefined, { forceRefetch: true }))
	try {
		await Promise.race([settled, request])
	} catch {
		// The outcome is read from session state below.
	} finally {
		request.unsubscribe()
	}

	// Whatever the session settled on, even if the epoch moved on meanwhile
	// (e.g. a /me 401 ended it: 'anonymous'). Only an account still waiting
	// on a newer transition is 'superseded'.
	const state = getState()
	const status = selectAccountStatus(state)
	if (status === 'hydrating' || status === 'unknown') {
		if (selectSessionEpoch(state) !== epoch) return 'superseded'
		dispatch(accountUnconfirmed())
		return 'unconfirmed'
	}
	return status
}
