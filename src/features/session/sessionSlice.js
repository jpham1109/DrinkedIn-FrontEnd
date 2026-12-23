import { createSlice } from '@reduxjs/toolkit'
import { useCallback } from 'react'
import { useStore } from 'react-redux'

// Client-side session state (ai/editorial-controls-plan.md §3.2, FE-1).
// Deliberately NOT persisted (registered beside `csrf` in app/store.js,
// outside redux-persist): the epoch only has meaning for requests issued by
// this page load, and a rehydrated value arriving after startup requests
// began would mark their responses stale.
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
//           persisted, provisional or unconfirmed account never does.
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
		// persisted account corrected at startup, a role change). An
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
// stores): every request then counts as current, i.e. today's behavior.
export const selectSessionEpoch = (state) => state.session?.epoch ?? 0
export const selectAccountStatus = (state) => state.session?.account ?? 'unknown'
export const selectIsAccountChecking = (state) => {
	const status = selectAccountStatus(state)
	return status === 'unknown' || status === 'hydrating'
}
export const selectIsAccountConfirmed = (state) => selectAccountStatus(state) === 'confirmed'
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
