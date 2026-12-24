import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../features/api/apiSlice.js'
import authReducer from '../features/auth/authSlice.js'
import csrfReducer from '../features/csrf/csrfSlice.js'
import sessionReducer from '../features/session/sessionSlice.js'
import { removeLegacyPersistedState } from './legacyStorage.js'

// The application store (FE-1.1). All state is memory-only: nothing is
// persisted to browser storage. The Rails session cookie (HttpOnly) is the
// credential, and GET /me — applied by the session base query
// (features/api/apiSlice.js) — is the only source of the account. After a
// reload the account starts empty with session status 'unknown' until /me
// settles (features/session/sessionSlice.js).
//
// `storage` is injectable for tests; the app uses window.localStorage.
export function createAppStore({ storage } = {}) {
	// Before the store exists: a previous version's persisted account must
	// be gone before anything could read it (legacyStorage.js).
	removeLegacyPersistedState(storage)

	return configureStore({
		reducer: {
			auth: authReducer,
			// The CSRF token (ai/auth-migration-plan.md PR 2 "CSRF token
			// lifecycle") and the session epoch/account status describe this
			// page load only.
			csrf: csrfReducer,
			session: sessionReducer,
			[apiSlice.reducerPath]: apiSlice.reducer,
		},
		// RTK Query's middleware enables caching, invalidation and polling.
		middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(apiSlice.middleware),
	})
}

const store = createAppStore()

export default store
