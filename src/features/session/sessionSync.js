import { useEffect } from 'react'
import { useDispatch } from 'react-redux'
import { beginSession, hydrateAccount } from '../api/apiSlice'
import { selectSessionEpoch } from './sessionSlice'
import { refreshCsrfToken } from '../csrf/csrfSlice'
import { broadcastSessionChange, isSessionSignal } from './sessionSignal'

// Another tab logged in, signed up, logged out, or found the session
// expired. The browser shares one session cookie between tabs, so this tab
// is already on whatever session that tab left behind; only the backend
// knows which. Reconcile with it:
//  1. start a new epoch with NO account and reset the API cache, so no
//     draft or editor state stays visible and every in-flight response
//     from before is obsolete;
//  2. ask GET /me who the session belongs to (confirmed, or anonymous);
//  3. fetch a CSRF token for that session (login and logout rotate it).
// A tab reacting to a notification never notifies in turn, so
// notifications can't loop. `broadcast` is only for a transition this tab
// originated but can't describe locally (a confirmed logout that overlapped
// another tab's login): other tabs must reconcile too.
export const revalidateSession =
	({ broadcast = false } = {}) =>
	async (dispatch, getState) => {
		dispatch(beginSession({ user: null }))
		if (broadcast) broadcastSessionChange(selectSessionEpoch(getState()))
		// The originating tab notified only after the new session's CSRF
		// secret existed (beginSession), so fetching in parallel with /me is
		// safe here: every response carries that same secret.
		const csrf = refreshCsrfToken(dispatch).catch((error) => {
			console.error('Failed to refresh CSRF token after a session change in another tab:', error)
		})
		const outcome = await dispatch(hydrateAccount())
		await csrf
		return outcome
	}

// Mounted once, in App.
export function useSessionSync() {
	const dispatch = useDispatch()
	useEffect(() => {
		const onStorage = (event) => {
			if (isSessionSignal(event)) dispatch(revalidateSession())
		}
		window.addEventListener('storage', onStorage)
		return () => window.removeEventListener('storage', onStorage)
	}, [dispatch])
}
