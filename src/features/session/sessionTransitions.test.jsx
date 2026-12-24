import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Provider, useSelector } from 'react-redux'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice, beginSession, endSession, hydrateAccount } from '../api/apiSlice'
import authReducer, { setCredentials, authApi } from '../auth/authSlice'
import csrfReducer from '../csrf/csrfSlice'
import sessionReducer, {
	selectAccountStatus,
	selectIsConfirmedEditor,
	selectSessionEpoch,
	accountConfirmed,
} from './sessionSlice'
import { SESSION_SIGNAL_KEY, resetSessionSignalForTests } from './sessionSignal'
import { revalidateSession, useSessionSync } from './sessionSync'
import { cocktailsApi, selectAllCocktails, useGetCocktailsQuery } from '../cocktails/cocktailsSlice'
import { likesApi } from '../likes/likesSlice'
import { AuthGateProvider } from '../../components/design-system/AuthGate'
import Login from '../auth/Login/Login'
import Signup from '../auth/Signup/Signup'
import NavBar from '../../components/NavBar/NavBar'
import CocktailCard from '../cocktails/CocktailCard/CocktailCard'
import Profile from '../auth/Profile/Profile'

// FE-1 session-transition and race tests (ai/editorial-controls-plan.md
// §3.2 items 1-6, FE-1 acceptance). Every race is made deterministic with
// held (deferred) responses the test releases itself — never timers.

// ---- harness ---------------------------------------------------------------

function deferred() {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

// Duck-typed Response, as in Signup.test.jsx.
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

// routes: { 'GET /me': [entry, ...] }, keyed by exact method + pathname.
// An entry is { status, body, hold?: Promise }. Calls past the end of a
// queue repeat its last entry. Unrouted calls answer 404.
function mockFetch(routes) {
	const cursors = {}
	const calls = []
	global.fetch = jest.fn(async (request) => {
		// REACT_APP_BACKEND_URL is unset under Jest, so request.url is the
		// relative string "undefined/me": route on the API path after it.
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
	const count = (key) => calls.filter((c) => c === key).length
	return { calls, count }
}

// Records every action type, to assert resets and their order.
function createTestStore({ user } = {}) {
	const actions = []
	const recorder = () => (next) => (action) => {
		if (action && typeof action === 'object') actions.push(action)
		return next(action)
	}
	const store = configureStore({
		reducer: {
			auth: authReducer,
			csrf: csrfReducer,
			session: sessionReducer,
			[apiSlice.reducerPath]: apiSlice.reducer,
		},
		middleware: (gDM) => gDM().concat(apiSlice.middleware, recorder),
		preloadedState: { csrf: { token: 'initial-token' } },
	})
	if (user) store.dispatch(setCredentials({ user })) // a stored account: in the app, a provisional login/signup account (nothing is persisted since FE-1.1)
	const resets = () => actions.filter((a) => a.type === apiSlice.util.resetApiState.type).length
	return { store, actions, resets }
}

const ok = (data) => ({ status: 200, body: { data } })
const unauthorized = {
	status: 401,
	body: { errors: [{ code: 'authentication_required', message: 'Invalid username or password.' }] },
}
const serverError = { status: 500, body: { errors: [{ code: 'internal' }] } }
const csrf = (token) => ok({ csrf_token: token })

const editor = {
	id: 1,
	username: 'founder',
	full_name: 'Founder',
	editor: true,
	cocktails: [{ id: 50 }],
	likes: [],
	followed_users: [],
	following_users: [],
}
// The login response omits an editor's draft data (decisions.md #38 item 10).
const editorFromMe = { ...editor, cocktails: [{ id: 50 }, { id: 90 }], likes: [{ id: 7, liked_cocktail_id: 90 }] }
const member = { id: 2, username: 'reader', full_name: 'Reader', editor: false, cocktails: [], likes: [], followed_users: [], following_users: [] }

const cocktail = (id, name, published) => ({
	id,
	name,
	description: '',
	ingredients: [],
	execution: '',
	photo: null,
	likes_count: 0,
	created_at: '2026-12-01T00:00:00Z',
	updated_at: '2026-12-01T00:00:00Z',
	published_at: published ? '2026-12-01T00:00:00Z' : null,
	category: { id: 1, name: 'Sours', definition: '' },
	bartender: null,
})
const PUBLISHED = cocktail(50, 'Published Sour', true)
const DRAFT = cocktail(90, 'Secret Draft', false)

const signalValue = () => window.localStorage.getItem(SESSION_SIGNAL_KEY)

beforeEach(() => {
	window.localStorage.clear()
	resetSessionSignalForTests()
	jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
	console.error.mockRestore()
})

// Subscribes to /me the way App/NavBar/ProtectedRoute do.
function MeSubscriber() {
	authApi.useGetUserQuery()
	return null
}

// Worst case for privacy: renders EVERY cached cocktail, drafts included.
function AllCachedCocktails() {
	useGetCocktailsQuery()
	const names = useSelector(selectAllCocktails).map((c) => c.name)
	return <ul>{names.map((n) => <li key={n}>{n}</li>)}</ul>
}

function SyncedApp() {
	useSessionSync()
	return <AllCachedCocktails />
}

// ---- startup -------------------------------------------------------------

describe('startup', () => {
	it('anonymous load: exactly one /me, no reset, account anonymous', async () => {
		const fetchMock = mockFetch({ 'GET /me': [unauthorized] })
		const { store, resets } = createTestStore()
		render(<Provider store={store}><MeSubscriber /><MeSubscriber /></Provider>)

		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))
		expect(fetchMock.count('GET /me')).toBe(1)
		expect(resets()).toBe(0)
		expect(signalValue()).toBeNull()
	})

	it('stored account with no session (/me 401): one reset, then no loop', async () => {
		const fetchMock = mockFetch({ 'GET /me': [unauthorized], 'GET /csrf_token': [csrf('fresh')] })
		const { store, resets } = createTestStore({ user: editor })
		render(<Provider store={store}><MeSubscriber /></Provider>)

		await waitFor(() => expect(store.getState().auth.user).toBeNull())
		// The re-subscribed hook asks once more and gets 401 as an anonymous
		// visitor: no second reset.
		await waitFor(() => expect(fetchMock.count('GET /me')).toBe(2))
		await waitFor(() => expect(store.getState().csrf.token).toBe('fresh'))
		expect(resets()).toBe(1)
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
	})

	it('stored account A, /me returns B: one reset, B replaces A, no loop', async () => {
		const fetchMock = mockFetch({ 'GET /me': [ok(member)] })
		const { store, resets } = createTestStore({ user: editor })
		render(<Provider store={store}><MeSubscriber /></Provider>)

		await waitFor(() => expect(store.getState().auth.user).toEqual(member))
		// The reset drops the startup entry; the re-subscribed hook asks once
		// more, gets the same account, and nothing resets again.
		await waitFor(() => expect(fetchMock.count('GET /me')).toBe(2))
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		expect(resets()).toBe(1)
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
	})

	it('/me server error: account unconfirmed, a stored editor flag grants nothing', async () => {
		mockFetch({ 'GET /me': [serverError] })
		const { store } = createTestStore({ user: editor })
		render(<Provider store={store}><MeSubscriber /></Provider>)

		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('unconfirmed'))
		expect(store.getState().auth.user.editor).toBe(true) // still stored…
		expect(selectIsConfirmedEditor(store.getState())).toBe(false) // …but never authoritative
	})
})

// ---- login and hydration ----------------------------------------------------

function renderLogin(store) {
	return render(
		<Provider store={store}>
			<MemoryRouter initialEntries={['/login']}>
				<AuthGateProvider>
					<MeSubscriber />
					<Routes>
						<Route path="/login" element={<Login />} />
						<Route path="/cocktails" element={<p>Cocktails page</p>} />
					</Routes>
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
}

async function submitLogin() {
	await userEvent.type(screen.getByLabelText(/username/i), 'founder')
	await userEvent.type(screen.getByLabelText(/^password$/i), 'secret123')
	await userEvent.click(screen.getByRole('button', { name: /log in/i }))
}

describe('login', () => {
	it('editor login: the fresh /me account replaces the login response, including draft likes', async () => {
		const fetchMock = mockFetch({
			'GET /me': [unauthorized, ok(editorFromMe)],
			'GET /csrf_token': [csrf('pre-login'), csrf('post-login')],
			'POST /login': [ok({ user: editor })],
		})
		const { store } = createTestStore()
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(store.getState().auth.user).toEqual(editorFromMe)
		expect(store.getState().auth.user.likes).toEqual([{ id: 7, liked_cocktail_id: 90 }])
		expect(selectIsConfirmedEditor(store.getState())).toBe(true)
		expect(store.getState().csrf.token).toBe('post-login')
		// A genuinely new /me after the login, despite the cached startup one.
		expect(fetchMock.calls.indexOf('GET /me', fetchMock.calls.indexOf('POST /login'))).toBeGreaterThan(-1)
		expect(fetchMock.count('GET /me')).toBe(2)
		// Other tabs are told to reconcile.
		expect(signalValue()).not.toBeNull()
	})

	it('hydration bypasses a cached, settled /me entry', async () => {
		const fetchMock = mockFetch({
			'GET /me': [ok(member), ok(editorFromMe)],
			'GET /csrf_token': [csrf('t')],
			'POST /login': [ok({ user: editor })],
		})
		const { store } = createTestStore({ user: member })
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		expect(fetchMock.count('GET /me')).toBe(1)

		await submitLogin()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(fetchMock.count('GET /me')).toBe(2)
		expect(store.getState().auth.user).toEqual(editorFromMe)
	})

	it('no editorial capability before hydration settles', async () => {
		const meGate = deferred()
		mockFetch({
			'GET /me': [unauthorized, { ...ok(editorFromMe), hold: meGate.promise }],
			'GET /csrf_token': [csrf('t')],
			'POST /login': [ok({ user: editor })],
		})
		const { store } = createTestStore()
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('hydrating'))
		// The provisional account says editor: true, but it isn't authoritative.
		expect(store.getState().auth.user.editor).toBe(true)
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(screen.queryByText('Cocktails page')).not.toBeInTheDocument()

		await act(async () => {
			meGate.resolve()
			await meGate.promise
		})
		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(selectIsConfirmedEditor(store.getState())).toBe(true)
	})

	it('a CSRF refresh failure after a successful login is not a login failure', async () => {
		mockFetch({
			'GET /me': [unauthorized, ok(member)],
			'GET /csrf_token': [csrf('pre-login'), serverError],
			'POST /login': [ok({ user: member })],
		})
		const { store } = createTestStore()
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(screen.queryByText(/couldn.t log you in/i)).not.toBeInTheDocument()
		expect(store.getState().auth.user).toEqual(member)
	})

	it('a /me failure after a successful login is not a login failure, and enables nothing editorial', async () => {
		mockFetch({
			'GET /me': [unauthorized, serverError],
			'GET /csrf_token': [csrf('t')],
			'POST /login': [ok({ user: editor })],
		})
		const { store } = createTestStore()
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(screen.queryByText(/couldn.t log you in/i)).not.toBeInTheDocument()
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
	})

	it('refreshes the CSRF token before the reset and /me, and notifies other tabs only after it', async () => {
		const fetchMock = mockFetch({
			'GET /me': [unauthorized, ok(editorFromMe)],
			'GET /csrf_token': [csrf('pre-login'), csrf('post-login')],
			'POST /login': [ok({ user: editor })],
		})
		const { store, actions } = createTestStore()
		let signalAtFirstPostLoginMe = 'not reached'
		const realFetch = global.fetch
		global.fetch = jest.fn(async (request) => {
			if (request.method === 'GET' && request.url.endsWith('/me') && fetchMock.count('POST /login') > 0) {
				if (signalAtFirstPostLoginMe === 'not reached') signalAtFirstPostLoginMe = signalValue()
			}
			return realFetch(request)
		})
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()
		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()

		const loginAt = fetchMock.calls.indexOf('POST /login')
		const postLoginCsrfAt = fetchMock.calls.indexOf('GET /csrf_token', loginAt)
		const postLoginMeAt = fetchMock.calls.indexOf('GET /me', loginAt)
		// Rails re-sends the session cookie on every response that loaded the
		// session: the new CSRF secret must exist before any post-login
		// request starts, or a slower response erases it.
		expect(postLoginCsrfAt).toBeGreaterThan(loginAt)
		expect(postLoginMeAt).toBeGreaterThan(postLoginCsrfAt)
		const tokenStoredAt = actions.findIndex(
			(a) => a.type?.endsWith('/fulfilled') && a.meta?.arg?.endpointName === 'fetchCsrfToken' && a.payload?.csrf_token === 'post-login'
		)
		const resetAt = actions.findIndex((a) => a.type === apiSlice.util.resetApiState.type)
		expect(tokenStoredAt).toBeGreaterThan(-1)
		expect(resetAt).toBeGreaterThan(tokenStoredAt)
		// The notification is written by the time /me runs, i.e. after the
		// CSRF refresh.
		expect(signalAtFirstPostLoginMe).not.toBeNull()
		expect(store.getState().csrf.token).toBe('post-login')
	})

	it('a session that ends before /me (another tab logged out) is reported on the login form', async () => {
		mockFetch({
			'GET /me': [unauthorized, unauthorized],
			'GET /csrf_token': [csrf('t')],
			'POST /login': [ok({ user: member })],
		})
		const { store } = createTestStore()
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitLogin()

		expect(await screen.findByText(/session ended before it could start/i)).toBeInTheDocument()
		expect(screen.queryByText('Cocktails page')).not.toBeInTheDocument()
		expect(store.getState().auth.user).toBeNull()
	})

	it('a failed login is a credentials error only: no session change, reset or notification', async () => {
		mockFetch({
			'GET /me': [ok(member)],
			'GET /csrf_token': [csrf('t')],
			'POST /login': [unauthorized],
		})
		// Already logged in as a member (the login page isn't guarded).
		const { store, resets } = createTestStore({ user: member })
		renderLogin(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		const epoch = selectSessionEpoch(store.getState())

		await submitLogin()

		expect(await screen.findByText(/couldn.t log you in/i)).toBeInTheDocument()
		expect(store.getState().auth.user).toEqual(member)
		expect(selectSessionEpoch(store.getState())).toBe(epoch)
		expect(resets()).toBe(0)
		expect(signalValue()).toBeNull()
	})
})

// ---- signup ------------------------------------------------------------------

// Public signup cannot grant editor access (signup_params doesn't permit
// `editor`, backend main 6208705), so the signup fixture is a non-editor.
const newMember = { id: 3, username: 'jamie', full_name: 'Jamie Pham', email: 'jamie@example.com', editor: false }
const newMemberFromMe = { ...newMember, cocktails: [], likes: [], followed_users: [], following_users: [] }

function renderSignup(store) {
	return render(
		<Provider store={store}>
			<MemoryRouter initialEntries={['/signup']}>
				<AuthGateProvider>
					<MeSubscriber />
					<Routes>
						<Route path="/signup" element={<Signup />} />
						<Route path="/cocktails" element={<p>Cocktails page</p>} />
					</Routes>
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
}

async function submitSignup() {
	await userEvent.type(screen.getByLabelText(/full name/i), 'Jamie Pham')
	await userEvent.type(screen.getByLabelText(/username/i), 'jamie')
	await userEvent.type(screen.getByLabelText(/^email$/i), 'jamie@example.com')
	await userEvent.type(screen.getByLabelText(/^password$/i), 'password123')
	await userEvent.type(screen.getByLabelText(/confirm password/i), 'password123')
	await userEvent.click(screen.getByRole('button', { name: /create account/i }))
}

describe('signup', () => {
	it('a new (non-editor) member is hydrated through a fresh GET /me', async () => {
		const fetchMock = mockFetch({
			'GET /me': [unauthorized, ok(newMemberFromMe)],
			'GET /csrf_token': [csrf('pre'), csrf('post')],
			'POST /signup': [{ status: 201, body: { data: { user: newMember } } }],
		})
		const { store } = createTestStore()
		renderSignup(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitSignup()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(fetchMock.count('GET /me')).toBe(2)
		expect(store.getState().auth.user).toEqual(newMemberFromMe)
		expect(selectAccountStatus(store.getState())).toBe('confirmed')
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(store.getState().csrf.token).toBe('post')
		expect(signalValue()).not.toBeNull()
	})

	it('a second submit while signing up sends no second POST /signup', async () => {
		const signupGate = deferred()
		const fetchMock = mockFetch({
			'GET /me': [unauthorized, ok(newMemberFromMe)],
			'GET /csrf_token': [csrf('t')],
			'POST /signup': [{ status: 201, body: { data: { user: newMember } }, hold: signupGate.promise }],
		})
		const { store } = createTestStore()
		renderSignup(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitSignup()
		await waitFor(() => expect(fetchMock.count('POST /signup')).toBe(1))
		// The form element's submit handler, bypassing the disabled button.
		await act(async () => {
			screen.getByRole('button', { name: /creat/i }).form.requestSubmit?.()
		})
		await act(async () => {
			signupGate.resolve()
			await signupGate.promise
		})

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(fetchMock.count('POST /signup')).toBe(1)
		expect(screen.queryByText(/couldn.t create your account/i)).not.toBeInTheDocument()
	})

	it('signup succeeds but /me fails: not a failed registration, and CSRF recovery still runs', async () => {
		const fetchMock = mockFetch({
			'GET /me': [unauthorized, serverError],
			'GET /csrf_token': [csrf('pre'), serverError, csrf('retried')],
			'POST /signup': [{ status: 201, body: { data: { user: newMember } } }],
		})
		const { store } = createTestStore()
		renderSignup(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))

		await submitSignup()

		expect(await screen.findByText('Cocktails page')).toBeInTheDocument()
		expect(screen.queryByText(/couldn.t create your account/i)).not.toBeInTheDocument()
		expect(store.getState().auth.user).toEqual(newMember) // provisional account kept
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')
		// The existing retry-once recovery ran after the first post-signup
		// refresh failed.
		expect(store.getState().csrf.token).toBe('retried')
		expect(fetchMock.count('POST /signup')).toBe(1)
	})
})

// ---- obsolete responses ----------------------------------------------------

describe('obsolete responses', () => {
	it('a late /me for the previous user, arriving after logout, does not restore it', async () => {
		const meGate = deferred()
		mockFetch({
			'GET /me': [{ ...ok(editorFromMe), hold: meGate.promise }, unauthorized],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore()
		store.dispatch(beginSession({ user: editor }))
		const hydration = store.dispatch(hydrateAccount())
		await waitFor(() => expect(global.fetch).toHaveBeenCalled())

		store.dispatch(endSession())
		await act(async () => {
			meGate.resolve()
			await hydration
		})

		// The logout settled the session: anonymous, never the late editor.
		expect(await hydration).toBe('anonymous')
		expect(store.getState().auth.user).toBeNull()
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
	})

	it('a late /me for the previous user, arriving after a different login, does not replace the new account', async () => {
		const oldMe = deferred()
		mockFetch({
			'GET /me': [{ ...ok(editorFromMe), hold: oldMe.promise }, ok(member)],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore()
		store.dispatch(beginSession({ user: editor }))
		const first = store.dispatch(hydrateAccount())
		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

		store.dispatch(beginSession({ user: member }))
		const second = await store.dispatch(hydrateAccount())
		expect(second).toBe('confirmed')

		await act(async () => {
			oldMe.resolve()
			await first
		})
		expect(store.getState().auth.user).toEqual(member)
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
	})

	it('a delayed 401 from the previous session does not end the new one', async () => {
		const likeGate = deferred()
		mockFetch({
			'POST /likes': [{ ...unauthorized, hold: likeGate.promise }],
			'GET /csrf_token': [csrf('t')],
		})
		const { store, resets } = createTestStore({ user: member })
		const like = store.dispatch(likesApi.endpoints.addNewLike.initiate({ liker_id: 2, liked_cocktail_id: 50 }))
		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

		store.dispatch(beginSession({ user: editor })) // a new login
		const epoch = selectSessionEpoch(store.getState())
		const resetsAfterLogin = resets()

		await act(async () => {
			likeGate.resolve()
			await like
		})
		const outcome = await like
		expect(outcome.error).toEqual({ status: 'STALE_SESSION' })
		expect(store.getState().auth.user).toEqual(editor)
		expect(selectSessionEpoch(store.getState())).toBe(epoch)
		expect(resets()).toBe(resetsAfterLogin)
	})

	it('a stale PATCH /me response is rejected, never merged into the new account', async () => {
		const patchGate = deferred()
		mockFetch({ 'PATCH /me': [{ ...ok({ ...editor, username: 'old-session' }), hold: patchGate.promise }] })
		const { store } = createTestStore({ user: editor })
		const update = store.dispatch(authApi.endpoints.updateUser.initiate(new FormData()))
		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

		store.dispatch(beginSession({ user: member }))
		await act(async () => {
			patchGate.resolve()
			await update
		})
		expect((await update).error).toEqual({ status: 'STALE_SESSION' })
		expect(store.getState().auth.user).toEqual(member)
	})

	it('a late editor /cocktails response never repopulates the cache after logout', async () => {
		const listGate = deferred()
		mockFetch({
			'GET /cocktails': [{ ...ok([PUBLISHED, DRAFT]), hold: listGate.promise }, ok([PUBLISHED])],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: editor })
		render(<Provider store={store}><AllCachedCocktails /></Provider>)
		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

		act(() => {
			store.dispatch(endSession())
		})
		expect(await screen.findByText('Published Sour')).toBeInTheDocument()

		await act(async () => {
			listGate.resolve()
			await listGate.promise
		})
		await waitFor(() => expect(selectAllCocktails(store.getState())).toHaveLength(1))
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
	})
})

// ---- expiry and logout -----------------------------------------------------

function renderNavBar(store) {
	return render(
		<Provider store={store}>
			<MemoryRouter initialEntries={['/']}>
				<AuthGateProvider>
					<MeSubscriber />
					<NavBar />
					<Routes>
						<Route path="/" element={<p>Home page</p>} />
						<Route path="/login" element={<p>Login page</p>} />
					</Routes>
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
}

describe('expiry and logout', () => {
	it('a current-session 401 ends the session once, even when several requests fail', async () => {
		const fetchMock = mockFetch({
			'POST /likes': [unauthorized],
			'DELETE /likes/3': [unauthorized],
			'GET /csrf_token': [csrf('fresh')],
		})
		const { store, resets } = createTestStore({ user: member })
		await Promise.all([
			store.dispatch(likesApi.endpoints.addNewLike.initiate({ liker_id: 2, liked_cocktail_id: 50 })),
			store.dispatch(likesApi.endpoints.deleteLike.initiate({ id: 3, cocktailId: 50 })),
		])

		expect(store.getState().auth.user).toBeNull()
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
		expect(resets()).toBe(1)
		await waitFor(() => expect(store.getState().csrf.token).toBe('fresh'))
		expect(fetchMock.count('GET /csrf_token')).toBe(1)
		// Confirmed expiry notifies other tabs to revalidate (once).
		expect(signalValue()).not.toBeNull()
	})

	it('ending a session resets the cache before fetching the new CSRF token', async () => {
		mockFetch({ 'GET /csrf_token': [csrf('after')] })
		const { store, actions } = createTestStore({ user: editor })
		store.dispatch(endSession())
		await waitFor(() => expect(store.getState().csrf.token).toBe('after'))

		const resetAt = actions.findIndex((a) => a.type === apiSlice.util.resetApiState.type)
		const csrfAt = actions.findIndex(
			(a) => a.type?.endsWith('/pending') && a.meta?.arg?.endpointName === 'fetchCsrfToken'
		)
		expect(resetAt).toBeGreaterThan(-1)
		expect(csrfAt).toBeGreaterThan(resetAt)
	})

	it('logout removes cached draft list and draft detail data', async () => {
		mockFetch({
			'GET /cocktails': [ok([PUBLISHED, DRAFT])],
			'GET /cocktails/90': [ok(DRAFT)],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: editor })
		store.dispatch(accountConfirmed(editor))
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
		await store.dispatch(cocktailsApi.endpoints.getCocktail.initiate(90))
		expect(selectAllCocktails(store.getState())).toHaveLength(2)

		store.dispatch(endSession())

		const queries = Object.values(store.getState().api.queries)
		expect(queries.some((q) => q?.data)).toBe(false)
		expect(JSON.stringify(store.getState().api)).not.toContain('Secret Draft')
	})

	it('NavBar: a logout that overlaps another transition still notifies other tabs', async () => {
		const logoutGate = deferred()
		mockFetch({
			'GET /me': [ok(member), ok(member), unauthorized],
			'DELETE /logout': [{ status: 204, body: undefined, hold: logoutGate.promise }],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])
		await waitFor(() => expect(global.fetch.mock.calls.length).toBeGreaterThanOrEqual(2))
		// Another tab's change reaches this tab while the DELETE is in flight.
		act(() => {
			store.dispatch(beginSession({ user: null }))
		})
		const signalBefore = signalValue()
		await act(async () => {
			logoutGate.resolve()
			await logoutGate.promise
		})

		expect(await screen.findByText('Login page')).toBeInTheDocument()
		await waitFor(() => expect(signalValue()).not.toBe(signalBefore))
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))
	})

	it('NavBar: a failed logout whose /me check finds no session completes the logout', async () => {
		mockFetch({
			'GET /me': [ok(member), unauthorized],
			'DELETE /logout': [serverError],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])

		expect(await screen.findByText('Login page')).toBeInTheDocument()
		expect(store.getState().auth.user).toBeNull()
		expect(screen.queryByText(/couldn.t log you out/i)).not.toBeInTheDocument()
	})
})

describe('logout safety (FE-1 review amendments)', () => {
	const csrfInvalid = { status: 422, body: { errors: [{ code: 'csrf_invalid', message: 'CSRF token invalid.' }] } }
	const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

	it('an obsolete logout is not retried after CSRF recovery: the newer session survives', async () => {
		const csrfGate = deferred()
		const fetchMock = mockFetch({
			'GET /me': [ok(member)],
			'DELETE /logout': [csrfInvalid, { status: 204, body: undefined }],
			'GET /csrf_token': [{ ...csrf('fresh'), hold: csrfGate.promise }],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])
		await waitFor(() => expect(fetchMock.count('GET /csrf_token')).toBe(1))
		// Another tab logs in while this tab recovers its CSRF token.
		act(() => {
			store.dispatch(beginSession({ user: editor }))
		})
		const signalBefore = signalValue()
		await act(async () => {
			csrfGate.resolve()
		})
		await waitFor(() => expect(store.getState().csrf.token).toBe('fresh'))
		await flush()

		expect(fetchMock.count('DELETE /logout')).toBe(1)
		expect(selectAccountStatus(store.getState())).not.toBe('anonymous')
		expect(store.getState().auth.user).not.toBeNull()
		expect(screen.queryByText('Login page')).not.toBeInTheDocument()
		expect(screen.queryByText(/couldn.t log you out/i)).not.toBeInTheDocument()
		expect(signalValue()).toBe(signalBefore)
	})

	it('a current logout is still retried once after CSRF recovery', async () => {
		const fetchMock = mockFetch({
			'GET /me': [ok(member), unauthorized],
			'DELETE /logout': [csrfInvalid, { status: 204, body: undefined }],
			'GET /csrf_token': [csrf('fresh')],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])

		expect(await screen.findByText('Login page')).toBeInTheDocument()
		expect(fetchMock.count('DELETE /logout')).toBe(2)
		expect(selectAccountStatus(store.getState())).toBe('anonymous')
	})

	it('failed logout: an account cleared for re-checking (hydrating) is not a confirmed logout', async () => {
		const fallbackGate = deferred()
		const recheckGate = deferred()
		mockFetch({
			'GET /me': [ok(member), { ...ok(member), hold: fallbackGate.promise }, { ...ok(member), hold: recheckGate.promise }],
			'DELETE /logout': [serverError],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])
		await waitFor(() => expect(global.fetch.mock.calls.length).toBe(3)) // /me, DELETE, fallback /me
		// Another tab's change: this tab clears its account and re-checks.
		act(() => {
			store.dispatch(beginSession({ user: null }))
		})
		await act(async () => {
			fallbackGate.resolve()
		})
		await flush()

		expect(store.getState().auth.user).toBeNull()
		expect(selectAccountStatus(store.getState())).toBe('hydrating')
		expect(screen.queryByText('Login page')).not.toBeInTheDocument()
		expect(screen.queryByText(/couldn.t log you out/i)).not.toBeInTheDocument()
		expect(signalValue()).toBeNull()

		await act(async () => {
			recheckGate.resolve()
		})
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		expect(store.getState().auth.user).toEqual(member)
	})

	it('failed logout: an account whose re-check failed (unconfirmed) is not a confirmed logout', async () => {
		const fallbackGate = deferred()
		mockFetch({
			'GET /me': [ok(member), { ...ok(member), hold: fallbackGate.promise }, serverError],
			'DELETE /logout': [serverError],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: member })
		renderNavBar(store)
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))

		await userEvent.click(screen.getAllByRole('button', { name: /log out/i })[0])
		await waitFor(() => expect(global.fetch.mock.calls.length).toBe(3))
		act(() => {
			store.dispatch(beginSession({ user: null }))
		})
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('unconfirmed'))
		await act(async () => {
			fallbackGate.resolve()
		})
		await flush()

		expect(store.getState().auth.user).toBeNull()
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')
		expect(screen.queryByText('Login page')).not.toBeInTheDocument()
		expect(signalValue()).toBeNull()
	})
})

describe('profile draft creations (FE-1 review amendment)', () => {
	beforeAll(() => {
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
	})

	const bartenderEditor = { ...editorFromMe, bartender: true }

	function renderProfile(store) {
		return render(
			<Provider store={store}>
				<MemoryRouter>
					<AuthGateProvider>
						<Profile />
					</AuthGateProvider>
				</MemoryRouter>
			</Provider>
		)
	}

	const hasLink = (href) =>
		screen.queryAllByRole('link', { hidden: true }).some((link) => link.getAttribute('href') === href)
	const draftRowVisible = () => ({
		name: !!screen.queryByText('Secret Draft'),
		deleteLabel: !!screen.queryByRole('button', { name: 'Delete Secret Draft', hidden: true }),
		editLink: hasLink('/cocktails/90/edit'),
	})
	const hidden = { name: false, deleteLabel: false, editLink: false }

	it('an unconfirmed editor account renders no part of a draft row; published rows keep their actions', async () => {
		mockFetch({ 'GET /cocktails': [ok([PUBLISHED, DRAFT])], 'GET /me': [serverError] })
		const { store } = createTestStore({ user: bartenderEditor })
		await store.dispatch(authApi.endpoints.getUser.initiate())
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')

		renderProfile(store)
		expect(await screen.findByRole('button', { name: 'Delete Published Sour', hidden: true })).toBeInTheDocument()
		expect(hasLink('/cocktails/50/edit')).toBe(true)
		expect(draftRowVisible()).toEqual(hidden)
	})

	it('a checking (hydrating) editor account renders no part of a draft row', async () => {
		mockFetch({ 'GET /cocktails': [ok([PUBLISHED, DRAFT])] })
		const { store } = createTestStore()
		store.dispatch(beginSession({ user: bartenderEditor }))
		expect(selectAccountStatus(store.getState())).toBe('hydrating')

		renderProfile(store)
		expect(await screen.findByRole('button', { name: 'Delete Published Sour', hidden: true })).toBeInTheDocument()
		expect(draftRowVisible()).toEqual(hidden)
	})

	it('losing editor rights removes the draft row and closes its open delete dialog', async () => {
		const fetchMock = mockFetch({
			'GET /cocktails': [ok([PUBLISHED, DRAFT])],
			'GET /me': [ok(bartenderEditor), ok({ ...bartenderEditor, editor: false })],
		})
		const { store } = createTestStore({ user: bartenderEditor })
		await store.dispatch(authApi.endpoints.getUser.initiate())
		expect(selectIsConfirmedEditor(store.getState())).toBe(true)

		renderProfile(store)
		await userEvent.click(await screen.findByRole('button', { name: 'Delete Secret Draft', hidden: true }))
		// getByRole only finds a <dialog> whose open attribute is set.
		expect(await screen.findByRole('dialog', { name: 'Delete Secret Draft?' })).toBeInTheDocument()

		// /me now reports the same user without editor rights.
		await act(async () => {
			await store.dispatch(authApi.endpoints.getUser.initiate(undefined, { forceRefetch: true }))
		})
		await waitFor(() => expect(selectIsConfirmedEditor(store.getState())).toBe(false))
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
		expect(draftRowVisible()).toEqual(hidden)
		expect(screen.queryByText(/Secret Draft/)).not.toBeInTheDocument()
		expect(fetchMock.count('DELETE /cocktails/90')).toBe(0)
	})
})

// ---- account changes -------------------------------------------------------

describe('account changes', () => {
	it('same user, role downgraded: cache reset and the account replaced', async () => {
		mockFetch({
			'GET /cocktails': [ok([PUBLISHED, DRAFT]), ok([PUBLISHED])],
			'GET /me': [ok({ ...editorFromMe, editor: false })],
		})
		const { store, resets } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
		expect(selectAllCocktails(store.getState())).toHaveLength(2)

		await store.dispatch(authApi.endpoints.getUser.initiate(undefined, { forceRefetch: true }))

		expect(resets()).toBe(1)
		expect(store.getState().auth.user.editor).toBe(false)
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
		expect(JSON.stringify(store.getState().api)).not.toContain('Secret Draft')
	})

	it('an account change discovered by /me makes in-flight requests for the previous account obsolete', async () => {
		const likeGate = deferred()
		mockFetch({
			'POST /likes': [{ ...ok({ id: 99, liked_cocktail_id: 50 }), hold: likeGate.promise }],
			'GET /me': [ok(member)], // another tab switched the shared session to `member`
		})
		const { store } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		const epoch = selectSessionEpoch(store.getState())
		const like = store.dispatch(likesApi.endpoints.addNewLike.initiate({ liker_id: 1, liked_cocktail_id: 50 }))
		await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

		await store.dispatch(authApi.endpoints.getUser.initiate(undefined, { forceRefetch: true }))
		expect(store.getState().auth.user).toEqual(member)
		expect(selectSessionEpoch(store.getState())).toBe(epoch + 1)

		await act(async () => {
			likeGate.resolve()
			await like
		})
		expect((await like).error).toEqual({ status: 'STALE_SESSION' })
		expect(store.getState().auth.user.likes).toEqual([])
	})

	it('editor to member switch: no draft renders, including while queries refetch', async () => {
		const memberList = deferred()
		mockFetch({
			'GET /cocktails': [ok([PUBLISHED, DRAFT]), { ...ok([PUBLISHED]), hold: memberList.promise }],
			'GET /me': [ok(member)],
			'GET /csrf_token': [csrf('t')],
		})
		const { store } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		render(<Provider store={store}><AllCachedCocktails /></Provider>)
		expect(await screen.findByText('Secret Draft')).toBeInTheDocument()

		await act(async () => {
			store.dispatch(beginSession({ user: member }))
		})
		// The member's list is still in flight: nothing from the editor's
		// cache may be on screen meanwhile.
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
		expect(screen.queryByText('Published Sour')).not.toBeInTheDocument()

		await act(async () => {
			memberList.resolve()
			await memberList.promise
		})
		expect(await screen.findByText('Published Sour')).toBeInTheDocument()
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
	})
})

// ---- draft cards ---------------------------------------------------------------

describe('draft cards', () => {
	function renderCard(store, id) {
		return render(
			<Provider store={store}>
				<MemoryRouter>
					<AuthGateProvider>
						<CocktailCard id={id} />
					</AuthGateProvider>
				</MemoryRouter>
			</Provider>
		)
	}

	it('an unconfirmed (stored) editor account never renders a draft card', async () => {
		mockFetch({ 'GET /cocktails': [ok([PUBLISHED, DRAFT])], 'GET /me': [serverError] })
		const { store } = createTestStore({ user: editorFromMe })
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
		await store.dispatch(authApi.endpoints.getUser.initiate())
		expect(selectAccountStatus(store.getState())).toBe('unconfirmed')

		renderCard(store, 90)
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
	})

	it('a confirmed editor sees their draft card', async () => {
		mockFetch({ 'GET /cocktails': [ok([PUBLISHED, DRAFT])] })
		const { store } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())

		renderCard(store, 90)
		expect(screen.getByText('Secret Draft')).toBeInTheDocument()
	})
})

// ---- cross-tab -------------------------------------------------------------

function notifyFromAnotherTab(key = SESSION_SIGNAL_KEY, newValue = 'transition-id') {
	window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: window.localStorage }))
}

describe('cross-tab notifications', () => {
	it('another tab logged out: drafts and the account clear here, and /me decides', async () => {
		mockFetch({
			'GET /cocktails': [ok([PUBLISHED, DRAFT]), ok([PUBLISHED])],
			'GET /me': [unauthorized],
			'GET /csrf_token': [csrf('rotated')],
		})
		const { store } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		render(<Provider store={store}><SyncedApp /></Provider>)
		expect(await screen.findByText('Secret Draft')).toBeInTheDocument()

		act(() => notifyFromAnotherTab())

		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('anonymous'))
		expect(store.getState().auth.user).toBeNull()
		expect(screen.queryByText('Secret Draft')).not.toBeInTheDocument()
		await waitFor(() => expect(store.getState().csrf.token).toBe('rotated'))
		// A receiving tab never notifies in turn: no feedback loop.
		expect(signalValue()).toBeNull()
	})

	it('another tab logged in as someone else: this tab adopts the backend account', async () => {
		mockFetch({ 'GET /me': [ok(member)], 'GET /csrf_token': [csrf('rotated')] })
		const { store, resets } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		render(<Provider store={store}><SyncedApp /></Provider>)

		act(() => notifyFromAnotherTab())

		await waitFor(() => expect(store.getState().auth.user).toEqual(member))
		expect(selectAccountStatus(store.getState())).toBe('confirmed')
		await waitFor(() => expect(store.getState().csrf.token).toBe('rotated'))
		// One reset for the notification; /me found no stored account to
		// compare against, so no second reset.
		expect(resets()).toBe(1)
		expect(signalValue()).toBeNull()
	})

	it('logout and login as the same account in another tab: revalidated, still confirmed', async () => {
		const fetchMock = mockFetch({ 'GET /me': [ok(editorFromMe)], 'GET /csrf_token': [csrf('rotated')] })
		const { store } = createTestStore({ user: editorFromMe })
		store.dispatch(accountConfirmed(editorFromMe))
		render(<Provider store={store}><SyncedApp /></Provider>)

		act(() => notifyFromAnotherTab())

		await waitFor(() => expect(fetchMock.count('GET /me')).toBe(1))
		await waitFor(() => expect(selectAccountStatus(store.getState())).toBe('confirmed'))
		expect(store.getState().auth.user).toEqual(editorFromMe)
		await waitFor(() => expect(store.getState().csrf.token).toBe('rotated'))
	})

	it('rapid successive notifications: the last one wins, earlier /me responses are obsolete', async () => {
		const firstMe = deferred()
		mockFetch({
			'GET /me': [{ ...ok(editorFromMe), hold: firstMe.promise }, ok(member)],
			'GET /csrf_token': [csrf('rotated')],
		})
		const { store } = createTestStore({ user: editorFromMe })
		render(<Provider store={store}><SyncedApp /></Provider>)

		act(() => notifyFromAnotherTab('kinpour:session', 'first'))
		await waitFor(() => expect(global.fetch.mock.calls.length).toBeGreaterThanOrEqual(1))
		act(() => notifyFromAnotherTab('kinpour:session', 'second'))
		await waitFor(() => expect(store.getState().auth.user).toEqual(member))

		await act(async () => {
			firstMe.resolve()
			await firstMe.promise
		})
		expect(store.getState().auth.user).toEqual(member)
		expect(selectIsConfirmedEditor(store.getState())).toBe(false)
	})

	it('ignores unrelated storage keys, including persist:root (removed by FE-1.1 cleanup in other tabs)', async () => {
		const fetchMock = mockFetch({})
		const { store, resets } = createTestStore({ user: member })
		render(<Provider store={store}><SyncedApp /></Provider>)
		const epoch = selectSessionEpoch(store.getState())

		act(() => notifyFromAnotherTab('persist:root', '{"user":"null"}'))
		act(() => notifyFromAnotherTab('something-else', 'x'))

		expect(selectSessionEpoch(store.getState())).toBe(epoch)
		expect(resets()).toBe(0)
		expect(fetchMock.count('GET /me')).toBe(0)
		expect(store.getState().auth.user).toEqual(member)
	})

	it('revalidateSession resolves with the backend outcome', async () => {
		mockFetch({ 'GET /me': [unauthorized], 'GET /csrf_token': [csrf('t')] })
		const { store } = createTestStore({ user: member })
		await expect(store.dispatch(revalidateSession())).resolves.toBe('anonymous')
	})
})
