import { createSlice } from '@reduxjs/toolkit'
import { useCallback } from 'react'
import { useStore } from 'react-redux'

// Client-side session state (ai/editorial-controls-plan.md §3.2, FE-1).
// Memory-only, like all application state (app/store.js, FE-1.1): the
// epoch only has meaning for requests issued by this page load.
//
// This module imports nothing from the API layer, so apiSlice.js, authSlice
// and csrfSlice can all depend on it without an import cycle.
//
// epoch   — bumped by every authentication transition (login, signup,
//           logout, confirmed expiry, cross-tab revalidation). A response to
//           a request issued under an older epoch is obsolete: the session
//           base query (apiSlice.js) turns it into a STALE_SESSION error, and
//           handlers re-check it before applying results (useSessionGuard).
// account — whether the stored account has been confirmed by GET /me for
//           the current session:
//             unknown      startup, /me not settled yet
//             hydrating    a transition happened, /me not settled yet
//             confirmed    /me succeeded for this epoch (authoritative)
//             unconfirmed  /me failed for a reason other than 401
//             anonymous    no session
//           Only `confirmed` may enable editorial functionality. A
//           provisional (login/signup response) or unconfirmed account
//           never does. After a reload the account starts empty and
//           'unknown' (no account is persisted, FE-1.1).
const initialState = { epoch: 0, account: 'unknown' }

const sessionSlice = createSlice({
	name: 'session',
	initialState,
	reducers: {
		// payload: { user } — the provisional account to show while
		// hydrating (the login/signup response), or null to clear it
		// (cross-tab revalidation). authSlice applies it.
		sessionBegan: (state) => {
			state.epoch += 1
			state.account = 'hydrating'
		},
		// authSlice clears the stored account on this action.
		sessionEnded: (state) => {
			state.epoch += 1
			state.account = 'anonymous'
		},
		// payload: the GET /me account. authSlice REPLACES the stored
		// account with it (never merges).
		accountConfirmed: (state) => {
			state.account = 'confirmed'
		},
		// /me for the current session returned a different account or role
		// than the one stored (another tab's change not yet signalled, a
		// provisional login account corrected by /me, a role change). An
		// authorization change is a new epoch: requests issued for the
		// previous account are obsolete. authSlice REPLACES the account.
		accountSwitched: (state) => {
			state.epoch += 1
			state.account = 'confirmed'
		},
		accountAnonymous: (state) => {
			state.account = 'anonymous'
		},
		accountUnconfirmed: (state) => {
			state.account = 'unconfirmed'
		},
	},
})

export const {
	sessionBegan,
	sessionEnded,
	accountConfirmed,
	accountSwitched,
	accountAnonymous,
	accountUnconfirmed,
} = sessionSlice.actions

export default sessionSlice.reducer

// Tolerates a store without the session reducer (older isolated test
// stores): every request then counts as current. Note that such a store's
// account status stays 'unknown', so selectAuthPresence reports 'checking'
// forever: a test store that renders NavBar, AuthGate or ProtectedRoute
// must include the session reducer, as the application store does.
export const selectSessionEpoch = (state) => state.session?.epoch ?? 0
export const selectAccountStatus = (state) => state.session?.account ?? 'unknown'
export const selectIsAccountChecking = (state) => {
	const status = selectAccountStatus(state)
	return status === 'unknown' || status === 'hydrating'
}
export const selectIsAccountConfirmed = (state) => selectAccountStatus(state) === 'confirmed'
// How the UI should treat the visitor (FE-1.1, founder decision D1):
//   checking     /me hasn't settled for this session yet
//   loggedIn     an account is stored: confirmed by /me, or the provisional
//                login/signup account whose /me failed ('unconfirmed' — it
//                can still log out, and nothing editorial is enabled)
//   loggedOut    the backend said there is no session (/me 401, or a
//                confirmed logout/expiry)
//   unavailable  /me failed and no account is stored: whether there is a
//                session is unknown. Temporarily unavailable, NOT logged
//                out — App shows the account notice with its retry.
// Decided from the session's account status: a missing account object alone
// is never evidence of logout.
export const selectAuthPresence = (state) => {
	const status = selectAccountStatus(state)
	if (status === 'anonymous') return 'loggedOut'
	if (status === 'unknown' || status === 'hydrating') return 'checking'
	return state.auth?.user ? 'loggedIn' : 'unavailable'
}

// The authoritative editor check FE-2's useEditorStatus/EditorRoute build on.
export const selectIsConfirmedEditor = (state) =>
	selectIsAccountConfirmed(state) && state.auth?.user?.editor === true

// Error status the session base query returns for an obsolete response.
export const STALE_SESSION = 'STALE_SESSION'
export const isStaleSessionError = (error) => error?.status === STALE_SESSION

// Wraps an endpoint's invalidatesTags so an obsolete response never
// invalidates the new session's cache (RTK 1.9.7 also invalidates on
// rejected-with-value, invalidationByTags.ts:24-27). A 401 ended the
// session itself (the session base query reset the cache), so there is
// nothing left to invalidate for it either.
export const unlessStale = (tags) => (result, error, arg) => {
	if (isStaleSessionError(error) || error?.status === 401) return []
	return typeof tags === 'function' ? tags(result, error, arg) : tags
}

// For handlers that apply a request's result to client state after an
// await (account relationships, component-local state, navigation, error
// messages). Call `begin()` synchronously before the request; the returned
// `isCurrent()` is false once any authentication transition has happened
// since, at the actual point of applying the result — which also covers
// the microtask gap between the base query's own check and the handler.
export function useSessionGuard() {
	const store = useStore()
	return useCallback(() => {
		const epoch = selectSessionEpoch(store.getState())
		return () => selectSessionEpoch(store.getState()) === epoch
	}, [store])
}
