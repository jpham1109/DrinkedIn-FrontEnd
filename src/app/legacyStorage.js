// Legacy browser-storage cleanup (FE-1.1, founder decisions D2/D3,
// 2026-12-23). The account is memory-only: the Rails session cookie is the
// credential and GET /me the authoritative account. Earlier versions of the
// app left two keys behind:
//   persist:root — redux-persist's copy of the whole `auth` slice (the
//                  account, including an editor's draft ids and likes);
//   token        — the pre-cookie bearer JWT (expired: 24h lifetime).
// Both are removed without being read: their contents are never parsed or
// rehydrated. Removal is idempotent (removing a missing key is a no-op and
// notifies no other tab).
//
// Deliberately targeted: never localStorage.clear(), which other tabs
// would see as a session change (sessionSignal.js treats key === null as
// one), and never the `kinpour:session` notification key.
//
// D3 (accepted limitation): a tab still running an older version of the
// app (with redux-persist) may write persist:root again until it reloads.
// Nothing in this version reads it, and every page load removes it again.
export const LEGACY_STORAGE_KEYS = ['persist:root', 'token']

// Storage may be unavailable (disabled, sandboxed iframe, privacy modes):
// even reading window.localStorage can throw a SecurityError.
function defaultStorage() {
	try {
		return window.localStorage
	} catch {
		return null
	}
}

export function removeLegacyPersistedState(storage = defaultStorage()) {
	if (!storage) return
	LEGACY_STORAGE_KEYS.forEach((key) => {
		try {
			storage.removeItem(key)
		} catch (error) {
			// Non-fatal: the app never reads these keys.
			console.error(`Failed to remove legacy storage key "${key}":`, error)
		}
	})
}
