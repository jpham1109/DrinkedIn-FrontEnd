import { createAppStore } from './store'
import { LEGACY_STORAGE_KEYS, removeLegacyPersistedState } from './legacyStorage'
import { apiSlice } from '../features/api/apiSlice'
import { SESSION_SIGNAL_KEY } from '../features/session/sessionSignal'

// FE-1.1: the application store is memory-only, and the legacy keys a
// previous version left behind are removed — never read — on startup.

// What a previous (redux-persist) version stored: the whole auth slice,
// each key JSON-encoded separately, including an editor's draft data.
const LEGACY_PERSISTED_EDITOR = JSON.stringify({
	user: JSON.stringify({
		id: 99,
		username: 'stale-editor',
		editor: true,
		cocktails: [{ id: 90 }],
		likes: [{ id: 7, liked_cocktail_id: 90 }],
	}),
	_persist: JSON.stringify({ version: -1, rehydrated: true }),
})

function seedLegacyAndCurrentKeys() {
	window.localStorage.setItem('persist:root', LEGACY_PERSISTED_EDITOR)
	window.localStorage.setItem('token', 'legacy.jwt.value')
	window.localStorage.setItem(SESSION_SIGNAL_KEY, 'transition-id')
	window.localStorage.setItem('unrelated', 'keep me')
	window.sessionStorage.setItem('unrelated-session', 'keep me too')
}

// A Storage double that records every call.
function recordingStorage({ removeItem } = {}) {
	const calls = []
	return {
		calls,
		getItem: jest.fn((key) => {
			calls.push(['getItem', key])
			return null
		}),
		setItem: jest.fn((key) => calls.push(['setItem', key])),
		clear: jest.fn(() => calls.push(['clear'])),
		removeItem: jest.fn((key) => {
			calls.push(['removeItem', key])
			if (removeItem) removeItem(key)
		}),
	}
}

beforeEach(() => {
	window.localStorage.clear()
	window.sessionStorage.clear()
	jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
	jest.restoreAllMocks()
})

describe('legacy storage cleanup', () => {
	it('removes persist:root and token, and preserves the session notification key and unrelated storage', () => {
		seedLegacyAndCurrentKeys()

		removeLegacyPersistedState()

		expect(window.localStorage.getItem('persist:root')).toBeNull()
		expect(window.localStorage.getItem('token')).toBeNull()
		expect(window.localStorage.getItem(SESSION_SIGNAL_KEY)).toBe('transition-id')
		expect(window.localStorage.getItem('unrelated')).toBe('keep me')
		expect(window.sessionStorage.getItem('unrelated-session')).toBe('keep me too')
	})

	it('only removes: never reads the legacy contents, writes, or clears', () => {
		const storage = recordingStorage()

		removeLegacyPersistedState(storage)

		expect(storage.calls).toEqual([
			['removeItem', 'persist:root'],
			['removeItem', 'token'],
		])
		expect(LEGACY_STORAGE_KEYS).toEqual(['persist:root', 'token'])
	})

	it('is idempotent', () => {
		seedLegacyAndCurrentKeys()
		removeLegacyPersistedState()
		const after = { ...window.localStorage }

		removeLegacyPersistedState()
		removeLegacyPersistedState()

		expect({ ...window.localStorage }).toEqual(after)
		expect(window.localStorage.getItem(SESSION_SIGNAL_KEY)).toBe('transition-id')
	})

	it('tolerates storage that throws on removal: still attempts every key', () => {
		const storage = recordingStorage({
			removeItem: () => {
				throw new Error('SecurityError')
			},
		})

		expect(() => removeLegacyPersistedState(storage)).not.toThrow()
		expect(storage.removeItem).toHaveBeenCalledTimes(2)
	})

	it('tolerates browser storage being entirely unavailable', () => {
		jest.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
			throw new Error('SecurityError: access denied')
		})

		expect(() => removeLegacyPersistedState()).not.toThrow()
		expect(() => removeLegacyPersistedState(null)).not.toThrow()
	})
})

describe('application store initialization', () => {
	it('removes a legacy persisted editor account and starts with no account, unconfirmed by /me', () => {
		seedLegacyAndCurrentKeys()

		const store = createAppStore()

		expect(window.localStorage.getItem('persist:root')).toBeNull()
		expect(window.localStorage.getItem('token')).toBeNull()
		expect(window.localStorage.getItem(SESSION_SIGNAL_KEY)).toBe('transition-id')
		expect(store.getState().auth.user).toBeNull()
		expect(store.getState().session).toEqual({ epoch: 0, account: 'unknown' })
		expect(store.getState().csrf.token).toBeNull()
		// Nothing redux-persist-shaped is left in the state.
		expect(store.getState().auth._persist).toBeUndefined()
		expect(JSON.stringify(store.getState())).not.toContain('stale-editor')
	})

	it('cleans up through an injected storage before the store exists', () => {
		const storage = recordingStorage()

		createAppStore({ storage })

		expect(storage.calls).toEqual([
			['removeItem', 'persist:root'],
			['removeItem', 'token'],
		])
	})

	it('starts even when browser storage is unavailable', () => {
		jest.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
			throw new Error('SecurityError: access denied')
		})

		const store = createAppStore()

		expect(store.getState().auth.user).toBeNull()
		expect(store.getState().session.account).toBe('unknown')
	})

	it("keeps RTK Query's API middleware: queries run and settle through the session base query", async () => {
		global.fetch = jest.fn(async () => ({
			ok: true,
			status: 200,
			headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
			clone() {
				return this
			},
			json: async () => ({ data: { id: 5, username: 'live', editor: false } }),
			text: async () => JSON.stringify({ data: { id: 5, username: 'live', editor: false } }),
		}))
		const store = createAppStore()

		const request = store.dispatch(apiSlice.endpoints.getUser.initiate())
		await request
		request.unsubscribe()

		// Applied by the session base query, and subscribed by the middleware.
		expect(store.getState().auth.user).toEqual({ id: 5, username: 'live', editor: false })
		expect(store.getState().session.account).toBe('confirmed')
		expect(Object.keys(store.getState().api.subscriptions)).toContain('getUser(undefined)')
	})

	it('the default application store performs the cleanup when the module loads', () => {
		seedLegacyAndCurrentKeys()

		let appStore
		jest.isolateModules(() => {
			appStore = require('./store').default
		})

		expect(window.localStorage.getItem('persist:root')).toBeNull()
		expect(window.localStorage.getItem('token')).toBeNull()
		expect(window.localStorage.getItem(SESSION_SIGNAL_KEY)).toBe('transition-id')
		expect(window.localStorage.getItem('unrelated')).toBe('keep me')
		expect(appStore.getState().auth.user).toBeNull()
	})
})
