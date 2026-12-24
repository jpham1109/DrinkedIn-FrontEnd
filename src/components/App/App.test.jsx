import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Provider } from 'react-redux'
import { MemoryRouter } from 'react-router-dom'
import App from './App'
import { createAppStore } from '../../app/store'
import { apiSlice } from '../../features/api/apiSlice'
import { authApi } from '../../features/auth/authSlice'
import { likesApi } from '../../features/likes/likesSlice'
import { followsApi } from '../../features/follows/followsSlice'
import { selectAccountStatus, selectIsConfirmedEditor } from '../../features/session/sessionSlice'
import { SESSION_SIGNAL_KEY, resetSessionSignalForTests } from '../../features/session/sessionSignal'

// FE-1.1 (memory-only account): the real application store (createAppStore,
// including its legacy-storage cleanup) and the real <App/> with its
// routes, NavBar, AuthGate and account notice. Held (deferred) responses
// make the timing deterministic.

if (!HTMLDialogElement.prototype.showModal) {
	HTMLDialogElement.prototype.showModal = function showModal() {
		this.open = true
	}
}
if (!HTMLDialogElement.prototype.close) {
	HTMLDialogElement.prototype.close = function close() {
		this.open = false
	}
}

function deferred() {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

function jsonResponse(status, body) {
	const response = {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
		json: async () => body,
		text: async () => (body === undefined ? '' : JSON.stringify(body)),
	}
	response.clone = () => jsonResponse(status, body)
	return response
}

// routes: { 'GET /me': [entry, ...] } by method + API path. An entry is
// { status, body, hold? }; calls past the end repeat the last entry.
// Unrouted calls answer 404.
function mockFetch(routes) {
	const cursors = {}
	const calls = []
	global.fetch = jest.fn(async (request) => {
		const path = request.url.replace(/^.*?undefined(?=\/)/, '').split('?')[0]
		const key = `${request.method} ${path}`
		calls.push(key)
		const queue = routes[key]
		if (!queue) return jsonResponse(404, { errors: [{ code: 'not_found' }] })
		const index = cursors[key] ?? 0
		cursors[key] = index + 1
		const entry = queue[Math.min(index, queue.length - 1)]
		if (entry.hold) await entry.hold
		return jsonResponse(entry.status, entry.body)
	})
	return { calls, count: (key) => calls.filter((c) => c === key).length }
}

const ok = (data) => ({ status: 200, body: { data } })
const noContent = { status: 204, body: undefined }
const unauthorized = { status: 401, body: { errors: [{ code: 'authentication_required', message: 'Not logged in.' }] } }
const serverError = { status: 500, body: { errors: [{ code: 'internal', message: 'Something went wrong.' }] } }
const csrf = ok({ csrf_token: 'token' })

const BARTENDER = { id: 7, username: 'alexr', full_name: 'Alex Rivera', avatar: null, location: null }
const cocktail = (id, name, published) => ({
	id,
	name,
	description: `${name} description`,
	ingredients: ['1 oz gin'],
	execution: 'Stir.',
	photo: null,
	likes_count: 0,
	created_at: '2026-12-01T00:00:00Z',
	updated_at: '2026-12-01T00:00:00Z',
	published_at: published ? '2026-12-01T00:00:00Z' : null,
	category: { id: 1, name: 'Sours', definition: '' },
	bartender: BARTENDER,
})
const PUBLISHED = cocktail(50, 'Published Sour', true)
const DRAFT = cocktail(90, 'Secret Draft', false)

const account = (overrides) => ({
	bartender: true,
	avatar: null,
	location: null,
	cocktails: [],
	likes: [],
	followed_users: [],
	following_users: [],
	...overrides,
})
const EDITOR = account({ id: 1, username: 'founder', full_name: 'Fran Founder', editor: true, cocktails: [{ id: 50 }, { id: 90 }] })
const MEMBER = account({ id: 2, username: 'reader', full_name: 'Robin Reader', editor: false, bartender: false })

// What a previous (redux-persist) version left: a DIFFERENT editor.
const STALE_NAME = 'Stale Persisted Editor'
function seedLegacyPersistedEditor() {
	window.localStorage.setItem(
		'persist:root',
		JSON.stringify({
			user: JSON.stringify(account({ id: 99, username: 'stale', full_name: STALE_NAME, editor: true, cocktails: [{ id: 90 }] })),
			_persist: JSON.stringify({ version: -1, rehydrated: true }),
		})
	)
	window.localStorage.setItem('token', 'legacy.jwt.value')
}

function renderApp(path) {
	const store = createAppStore()
	const view = render(
		<Provider store={store}>
			<MemoryRouter initialEntries={[path]}>
				<App />
			</MemoryRouter>
		</Provider>
	)
	return { store, ...view }
}

const NOTICE = /we couldn.t load your account details/i
// The NavBar's account links (the global footer always links to /login).
// The NavBar's <header> is the first banner; some pages render their own.
const navLoginLinks = () => within(screen.getAllByRole('banner')[0]).queryAllByRole('link', { name: /^log in$/i })
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
	window.localStorage.clear()
	window.sessionStorage.clear()
	resetSessionSignalForTests()
	jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
	jest.restoreAllMocks()
})

describe('startup with a memory-only account', () => {
	it('hard refresh with a valid session: only GET /me restores the account, never the legacy persisted one', async () => {
		seedLegacyPersistedEditor()
		const meHeld = deferred()
		mockFetch({
			'GET /me': [{ ...ok(EDITOR), hold: meHeld.promise }],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED, DRAFT])],
		})
		const { store } = renderApp('/profile')

		// Legacy keys are gone before anything could read them.
		expect(window.localStorage.getItem('persist:root')).toBeNull()
		expect(window.localStorage.getItem('token')).toBeNull()
		// While /me is pending: checking, no account, nothing editorial.
		expect(await screen.findByText('Checking login status...')).toBeInTheDocument()
		expect(store.getState().auth.user).toBeNull()
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(screen.queryByText(STALE_NAME)).not.toBeInTheDocument()
		expect(navLoginLinks()).toHaveLength(0)

		await act(async () => {
			meHeld.resolve()
		})

		expect((await screen.findAllByText('Fran Founder')).length).toBeGreaterThan(0)
		expect(selectAccountStatus(store.getState())).toBe('confirmed')
		expect(selectIsConfirmedEditor(store.getState())).toBe(true)
		// The confirmed editor's own draft appears only now, from /me.
		expect(await screen.findByRole('button', { name: 'Delete Secret Draft', hidden: true })).toBeInTheDocument()
		expect(screen.queryByText(STALE_NAME)).not.toBeInTheDocument()
	})

	it('anonymous startup: the legacy account is never restored, one /me, no reset loop', async () => {
		seedLegacyPersistedEditor()
		const fetchMock = mockFetch({
			'GET /me': [unauthorized],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED])],
			'GET /categories': [ok([])],
		})
		const { store } = renderApp('/')

		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))
		await waitFor(() => expect(navLoginLinks().length).toBeGreaterThan(0))
		await flush()
		await flush()

		expect(fetchMock.count('GET /me')).toBe(1)
		expect(store.getState().session.epoch).toBe(0) // no session transition, so no reset
		expect(store.getState().auth.user).toBeNull()
		expect(screen.queryByText(STALE_NAME)).not.toBeInTheDocument()
		expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
	})

	it('direct /profile with an expired session redirects to login', async () => {
		mockFetch({ 'GET /me': [unauthorized], 'GET /csrf_token': [csrf] })
		renderApp('/profile')

		expect(await screen.findByRole('button', { name: /^log in$/i })).toBeInTheDocument()
		expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
	})

	it('direct /profile with a valid session renders the profile', async () => {
		mockFetch({ 'GET /me': [ok(MEMBER)], 'GET /csrf_token': [csrf], 'GET /cocktails': [ok([PUBLISHED])] })
		renderApp('/profile')

		expect((await screen.findAllByText('Robin Reader')).length).toBeGreaterThan(0)
		expect(screen.getByRole('tablist', { name: /your profile/i })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /^log in$/i })).not.toBeInTheDocument()
	})
})

describe('failed account hydration is unavailable, not logged out', () => {
	it('initial /me failure on /profile: no redirect, one notice, no endless checking, no login links; retry succeeds', async () => {
		const fetchMock = mockFetch({
			'GET /me': [serverError, ok(MEMBER)],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED])],
		})
		const { store } = renderApp('/profile')

		expect(await screen.findByText(NOTICE)).toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')
		expect(screen.getAllByText(NOTICE)).toHaveLength(1)
		expect(screen.queryByText('Checking login status...')).not.toBeInTheDocument()
		expect(screen.queryByText(/checking your account/i)).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /^log in$/i })).not.toBeInTheDocument() // not redirected
		expect(navLoginLinks()).toHaveLength(0)
		expect(screen.queryByRole('button', { name: /log out/i })).not.toBeInTheDocument()

		await userEvent.click(screen.getByRole('button', { name: /try again/i }))

		expect((await screen.findAllByText('Robin Reader')).length).toBeGreaterThan(0)
		expect(screen.getByRole('tablist', { name: /your profile/i })).toBeInTheDocument()
		expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
		expect(fetchMock.count('GET /me')).toBe(2)
	})

	it('initial /me failure, then a retry that finds no session (401): logged out, redirected to login', async () => {
		mockFetch({ 'GET /me': [serverError, unauthorized], 'GET /csrf_token': [csrf] })
		const { store } = renderApp('/profile')

		await userEvent.click(await screen.findByRole('button', { name: /try again/i }))

		expect(await screen.findByRole('button', { name: /^log in$/i })).toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
		expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
		expect(navLoginLinks().length).toBeGreaterThan(0)
	})

	it('Like and Follow while the account is unavailable: no login prompt and no mutation', async () => {
		const fetchMock = mockFetch({
			'GET /me': [serverError],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED])],
			'GET /cocktails/50': [ok(PUBLISHED)],
			'POST /likes': [ok({ id: 1, liker_id: 2, liked_cocktail_id: 50 })],
			'POST /follows': [ok({ id: 1, follower_id: 2, followee_id: 7 })],
		})
		renderApp('/cocktails/50')
		expect(await screen.findByText(NOTICE)).toBeInTheDocument()
		expect(await screen.findByRole('heading', { level: 1, name: 'Published Sour' })).toBeInTheDocument()

		await userEvent.click(screen.getByRole('button', { name: /^like published sour/i }))
		await userEvent.click(screen.getByRole('button', { name: /^follow alex rivera$/i }))
		await flush()

		expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
		expect(screen.queryByText(/save published sour for later/i)).not.toBeInTheDocument()
		expect(screen.queryByText(/follow alex rivera/i, { selector: 'h2' })).not.toBeInTheDocument()
		expect(fetchMock.count('POST /likes')).toBe(0)
		expect(fetchMock.count('POST /follows')).toBe(0)
	})

	it('anonymous visitors still get the login prompt for Like', async () => {
		const fetchMock = mockFetch({
			'GET /me': [unauthorized],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED])],
			'GET /cocktails/50': [ok(PUBLISHED)],
		})
		renderApp('/cocktails/50')
		expect(await screen.findByRole('heading', { level: 1, name: 'Published Sour' })).toBeInTheDocument()
		await waitFor(() => expect(navLoginLinks().length).toBeGreaterThan(0))

		await userEvent.click(screen.getByRole('button', { name: /^like published sour/i }))

		expect(await screen.findByRole('dialog', { name: /save published sour for later/i })).toBeInTheDocument()
		expect(fetchMock.count('POST /likes')).toBe(0)
	})

	it('login succeeds but /me fails: the provisional account stays logged in (not editorial) and can log out', async () => {
		mockFetch({
			'GET /me': [unauthorized, serverError, unauthorized],
			'GET /csrf_token': [csrf],
			'POST /login': [ok({ user: EDITOR })],
			'GET /cocktails': [ok([PUBLISHED])],
			'GET /categories': [ok([])],
			'DELETE /logout': [noContent],
		})
		const { store } = renderApp('/login')
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await userEvent.type(await screen.findByLabelText(/username/i), 'founder')
		await userEvent.type(screen.getByLabelText(/^password$/i), 'secret123')
		await userEvent.click(screen.getByRole('button', { name: /^log in$/i }))

		expect(await screen.findByText(NOTICE)).toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(navLoginLinks()).toHaveLength(0)

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])

		expect(await screen.findByRole('button', { name: /^log in$/i })).toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
		expect(store.getState().auth.user).toBeNull()
	})
})

describe('no account data in browser storage', () => {
	it('after login, hydration, a profile update, likes, follows and logout, only the transition id is ever written', async () => {
		const localWrites = []
		const realSetItem = Storage.prototype.setItem
		jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(key, value) {
			localWrites.push({ area: this === window.sessionStorage ? 'session' : 'local', key, value })
			return realSetItem.call(this, key, value)
		})
		// The session stays valid (mutations refetch /me) until logout.
		const meQueue = [unauthorized, ok(EDITOR)]
		const fetchMock = mockFetch({
			'GET /me': meQueue,
			'GET /csrf_token': [csrf],
			'POST /login': [ok({ user: EDITOR })],
			'GET /cocktails': [ok([PUBLISHED, DRAFT])],
			'GET /categories': [ok([])],
			'PATCH /me': [ok({ ...EDITOR, full_name: 'Fran Updated' })],
			'POST /likes': [ok({ id: 11, liker_id: 1, liked_cocktail_id: 50 })],
			'DELETE /likes/11': [noContent],
			'POST /follows': [ok({ id: 12, follower_id: 1, followee_id: 7 })],
			'DELETE /follows/12': [noContent],
			'DELETE /logout': [noContent],
		})
		const { store } = renderApp('/login')
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await userEvent.type(await screen.findByLabelText(/username/i), 'founder')
		await userEvent.type(screen.getByLabelText(/^password$/i), 'secret123')
		await userEvent.click(screen.getByRole('button', { name: /^log in$/i }))
		await waitFor(() => expect(selectIsConfirmedEditor(store.getState())).toBe(true))

		await act(async () => {
			await store.dispatch(authApi.endpoints.updateUser.initiate(new FormData()))
			await store.dispatch(likesApi.endpoints.addNewLike.initiate({ liked_cocktail_id: 50 }))
			await store.dispatch(likesApi.endpoints.deleteLike.initiate({ id: 11, cocktailId: 50 }))
			await store.dispatch(followsApi.endpoints.addNewFollow.initiate({ followee_id: 7 }))
			await store.dispatch(followsApi.endpoints.deleteFollow.initiate(12))
		})
		expect(fetchMock.count('PATCH /me')).toBe(1)
		expect(fetchMock.count('POST /follows')).toBe(1)
		expect(selectIsConfirmedEditor(store.getState())).toBe(true)

		meQueue.push(unauthorized) // the server-side session ends with the logout
		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])
		expect(await screen.findByRole('button', { name: /^log in$/i })).toBeInTheDocument()

		// Login and logout each wrote one transition id; nothing else, ever.
		expect(localWrites.length).toBeGreaterThan(0)
		localWrites.forEach((write) => {
			expect(write.area).toBe('local')
			expect(write.key).toBe(SESSION_SIGNAL_KEY)
			expect(write.value).toMatch(/^[a-z0-9]+-[a-z0-9]+$/)
		})
		expect(Object.keys(window.localStorage)).toEqual([SESSION_SIGNAL_KEY])
		expect(window.sessionStorage).toHaveLength(0)
		const stored = window.localStorage.getItem(SESSION_SIGNAL_KEY)
		;['founder', 'Fran', 'Secret Draft', '"id"', 'token', 'editor'].forEach((fragment) => {
			expect(stored).not.toContain(fragment)
		})
	})
})

describe('cross-tab synchronization on the real store', () => {
	const notifyFromAnotherTab = () =>
		window.dispatchEvent(
			new StorageEvent('storage', { key: SESSION_SIGNAL_KEY, newValue: 'other-tab', storageArea: window.localStorage })
		)

	it('account switch, then logout, in another tab: this tab follows the backend each time', async () => {
		mockFetch({
			'GET /me': [ok(EDITOR), ok(MEMBER), unauthorized],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED, DRAFT])],
		})
		const { store } = renderApp('/profile')
		expect(await screen.findByRole('button', { name: 'Delete Secret Draft', hidden: true })).toBeInTheDocument()

		act(() => notifyFromAnotherTab())
		await waitFor(() => expect(store.getState().auth.user?.id).toBe(MEMBER.id))
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
		expect((await screen.findAllByText('Robin Reader')).length).toBeGreaterThan(0)

		act(() => notifyFromAnotherTab())
		expect(await screen.findByRole('button', { name: /^log in$/i })).toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
		// A receiving tab never writes the notification key itself.
		expect(window.localStorage.getItem(SESSION_SIGNAL_KEY)).toBeNull()
	})

	it('login in another tab: an anonymous tab adopts the backend account', async () => {
		mockFetch({
			'GET /me': [unauthorized, ok(MEMBER)],
			'GET /csrf_token': [csrf],
			'GET /cocktails': [ok([PUBLISHED])],
			'GET /categories': [ok([])],
		})
		const { store } = renderApp('/')
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		act(() => notifyFromAnotherTab())

		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		expect(store.getState().auth.user).toEqual(MEMBER)
		await waitFor(() => expect(navLoginLinks()).toHaveLength(0))
	})
})

// Keep the module-level API state from leaking between files.
afterAll(() => {
	apiSlice.util.resetApiState()
})
