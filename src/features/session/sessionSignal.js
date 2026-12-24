// Cross-tab session notification (founder decision 2026-12-20, replacing
// the persist:root listener in ai/editorial-controls-plan.md §3.2 item 3;
// persist:root itself no longer exists — FE-1.1 removes it on load, and
// the storage event that removal causes in other tabs is ignored here).
//
// The value is ONLY a random transition id. It carries no user id, role or
// token: it is an invalidation signal, never a credential or an account
// representation. A tab that receives it discards its cached data and asks
// the backend (GET /me) who the shared session cookie now belongs to.
//
// Written only by the tab where a transition originates: a successful login
// or signup, a confirmed logout, or a confirmed session expiry. A tab that
// is reacting to a received signal never writes one (no feedback loops), and
// the browser never delivers a tab's own writes back to it. Likes, follows
// and profile edits never write it.
//
// Dependency-free so apiSlice.js can import it without a cycle.
export const SESSION_SIGNAL_KEY = 'kinpour:session'

let lastBroadcastEpoch = null

const newTransitionId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

// At most one notification per session epoch, so a logout confirmed both
// by the server and by a /me 401 in the same transition notifies once.
export function broadcastSessionChange(epoch) {
	if (epoch === lastBroadcastEpoch) return
	lastBroadcastEpoch = epoch
	try {
		window.localStorage.setItem(SESSION_SIGNAL_KEY, newTransitionId())
	} catch (error) {
		// Storage unavailable (private mode quota, disabled storage). Other
		// tabs then reconcile on their own next request or reload instead.
		console.error('Failed to notify other tabs of a session change:', error)
	}
}

// key === null is localStorage.clear() in another tab: treat it as a
// possible session change too and reconcile.
export const isSessionSignal = (event) =>
	(event.key === SESSION_SIGNAL_KEY || event.key === null) &&
	(!event.storageArea || event.storageArea === window.localStorage)

// Test-only: forget the per-epoch de-duplication between test cases.
export function resetSessionSignalForTests() {
	lastBroadcastEpoch = null
}
