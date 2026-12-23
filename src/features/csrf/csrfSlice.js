import { createSlice } from '@reduxjs/toolkit'
import { apiSlice } from '../api/apiSlice'
import { isStaleSessionError } from '../session/sessionSlice'

// GET /csrf_token as a MUTATION (FE-1, founder-approved 2026-12-20), not a
// query. A query's unwrap() resolves from the cache (RTK 1.9.7), so a
// session reset while the request is in flight would hand callers
// `undefined` and drop the token. A mutation's unwrap() resolves from its own
// request, and mutations aren't cached, so a reset can't affect it. It still
// goes through the session base query: a token fetched for an earlier
// session comes back as STALE_SESSION and is never stored.
export const csrfApi = apiSlice.injectEndpoints({
	endpoints: (builder) => ({
		fetchCsrfToken: builder.mutation({
			query: () => ({ url: '/csrf_token', method: 'GET' }),
		}),
	}),
})

// In-memory CSRF token store (ai/auth-migration-plan.md PR 2 "CSRF token
// lifecycle"). Deliberately a plain, non-persisted slice — NOT wrapped in
// redux-persist like authSlice is (see app/store.js) — the token must
// never end up in localStorage.
const csrfSlice = createSlice({
	name: 'csrf',
	initialState: { token: null },
	reducers: {
		setCsrfToken: (state, action) => {
			state.token = action.payload
		},
	},
	extraReducers: (builder) => {
		// Every successful fetch for the current session stores its token,
		// including fetches no component awaits (endSession's). envelope-
		// BaseQuery has already unwrapped { data: ... }, so the payload is
		// { csrf_token: '...' }.
		builder.addMatcher(csrfApi.endpoints.fetchCsrfToken.matchFulfilled, (state, action) => {
			state.token = action.payload?.csrf_token ?? null
		})
	},
})

export const { setCsrfToken } = csrfSlice.actions
export default csrfSlice.reducer

export const selectCsrfToken = (state) => state.csrf.token

// Fetches a fresh CSRF token and stores it (via the matcher above). Call
// before submitting login/signup, and again after a successful
// login/signup/logout — the backend rotates the underlying session's CSRF
// secret on each of those (reset_session), invalidating whatever token was
// fetched before.
//
// If an authentication transition overtakes the request (STALE_SESSION),
// the token it fetched belongs to the previous session: fetch again for the
// current one instead of reporting a failure (bounded, for a burst of
// transitions).
const MAX_STALE_RETRIES = 3
export const refreshCsrfToken = async (dispatch) => {
	for (let attempt = 0; ; attempt += 1) {
		try {
			const result = await dispatch(
				csrfApi.endpoints.fetchCsrfToken.initiate(undefined, { track: false })
			).unwrap()
			return result.csrf_token
		} catch (error) {
			if (attempt < MAX_STALE_RETRIES && isStaleSessionError(error)) continue
			throw error
		}
	}
}
