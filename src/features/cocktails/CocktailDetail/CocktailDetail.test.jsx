import { render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../../api/apiSlice'
import authReducer, { setCredentials } from '../../auth/authSlice'
import csrfReducer from '../../csrf/csrfSlice'
import sessionReducer, { accountConfirmed } from '../../session/sessionSlice'
import { AuthGateProvider } from '../../../components/design-system/AuthGate'
import CocktailDetail from './CocktailDetail'

// FE-1 (ai/editorial-controls-plan.md §3.2): a draft detail renders only
// for an account GET /me has confirmed as an editor in this session —
// never for a provisional or unconfirmed account, and never while the
// account is still being checked.

// jsdom has no <dialog>.showModal()/close() (see Profile.test.jsx).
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

function createTestStore() {
	return configureStore({
		reducer: {
			auth: authReducer,
			csrf: csrfReducer,
			session: sessionReducer,
			[apiSlice.reducerPath]: apiSlice.reducer,
		},
		middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(apiSlice.middleware),
		preloadedState: { csrf: { token: 'test-csrf-token' } },
	})
}

function jsonResponse(status, body) {
	const response = {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
		json: async () => body,
		text: async () => (body === null || body === undefined ? '' : JSON.stringify(body)),
	}
	response.clone = () => jsonResponse(status, body)
	return response
}

function apiPath(url) {
	return new URL(url, 'http://localhost').pathname.replace(/^\/undefined(?=\/)/, '')
}

function mockServer(handlers) {
	const calls = []
	global.fetch = jest.fn(async (request) => {
		const key = `${request.method} ${apiPath(request.url)}`
		calls.push(key)
		const handler = handlers[key]
		if (!handler) return jsonResponse(404, { errors: [{ code: 'not_found' }] })
		const entry = typeof handler === 'function' ? handler() : handler
		if (entry.hold) await entry.hold
		return jsonResponse(entry.status, entry.body)
	})
	return { calls, count: (key) => calls.filter((c) => c === key).length }
}

const ok = (data, status = 200) => ({ status, body: { data } })
const unauthorized = { status: 401, body: { errors: [{ code: 'unauthorized' }] } }

const category = (id, name) => ({ id, name, definition: `${name} definition` })
const CAT1 = category(1, 'Classics')
const CAT2 = category(2, 'Tiki')
const CAT3 = category(3, 'Sours')
const bartender = { id: 20, full_name: 'Alex Rivera', username: 'alexr' }

function cocktail({ id, name, likes, cat, photo = null, created, published = true }) {
	return {
		id,
		name,
		description: `${name} description`,
		ingredients: ['1 oz gin'],
		execution: 'Stir.',
		photo,
		likes_count: likes,
		created_at: created,
		updated_at: created,
		published_at: published ? created : null,
		category: cat,
		bartender,
	}
}

const P1 = cocktail({ id: 1, name: 'Published One', likes: 5, cat: CAT1, created: '2026-01-01T00:00:00Z' })
const D1 = cocktail({
	id: 2,
	name: 'Secret Draft One',
	likes: 99,
	cat: CAT1,
	photo: 'https://example.com/d1.jpg',
	created: '2026-06-01T00:00:00Z',
	published: false,
})
const P2 = cocktail({
	id: 3,
	name: 'Published Two',
	likes: 0,
	cat: CAT2,
	photo: 'https://example.com/p2.jpg',
	created: '2026-03-01T00:00:00Z',
})
const P3 = cocktail({ id: 4, name: 'Published Three', likes: 0, cat: CAT2, created: '2026-02-01T00:00:00Z' })
const D2 = cocktail({
	id: 5,
	name: 'Secret Draft Two',
	likes: 3,
	cat: CAT3,
	created: '2026-05-01T00:00:00Z',
	published: false,
})
const MIXED = [P1, D1, P2, P3, D2]
const PUBLIC_ONLY = [P1, P2, P3]

// Embedded snapshots deliberately include the drafts: counts must not
// come from them.

const editorUser = {
	id: 30,
	username: 'ed',
	full_name: 'Eddie Editor',
	bartender: false,
	editor: true,
	avatar: null,
	cocktails: [],
	likes: [],
	followed_users: [],
	following_users: [],
}

const serverError = { status: 500, body: { errors: [{ code: 'internal_error' }] } }
const notFound = { status: 404, body: { errors: [{ code: 'not_found' }] } }

function deferred() {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

// Records whether the text was ever inserted into the document, even if a
// later commit in the same task replaced it.
function watchForText(text) {
	let seen = false
	const check = (node) => {
		if (node && node.textContent && node.textContent.includes(text)) seen = true
	}
	const observer = new MutationObserver((records) => {
		for (const record of records) {
			if (record.type === 'characterData') check(record.target)
			record.addedNodes.forEach(check)
		}
	})
	observer.observe(document.body, { childList: true, subtree: true, characterData: true })
	return {
		get seen() {
			return seen
		},
		stop: () => observer.disconnect(),
	}
}

function renderDetail(store, id) {
	return render(
		<Provider store={store}>
			<MemoryRouter initialEntries={[`/cocktails/${id}`]}>
				<AuthGateProvider>
					<Routes>
						<Route path="/cocktails/:id" element={<CocktailDetail />} />
					</Routes>
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
}

const draftQuery = (store) => store.getState().api.queries['getCocktail(2)']

describe('CocktailDetail — draft visibility', () => {
	let watcher
	afterEach(() => watcher?.stop())

	it('renders a draft for a confirmed editor', async () => {
		mockServer({
			'GET /me': () => ok(editorUser),
			'GET /cocktails': () => ok(MIXED),
			'GET /cocktails/2': () => ok(D1),
		})
		const store = createTestStore()
		store.dispatch(accountConfirmed(editorUser))
		watcher = watchForText('Secret Draft One')
		renderDetail(store, 2)

		expect(await screen.findByRole('heading', { level: 1, name: 'Secret Draft One' })).toBeInTheDocument()
		// Positive control for the watcher the negative cases rely on.
		await waitFor(() => expect(watcher.seen).toBe(true))
	})

	it('shows the skeleton while /me is pending, then not-found when /me fails with a non-401 error (stored, unconfirmed editor flag)', async () => {
		const meHeld = deferred()
		mockServer({
			'GET /me': () => ({ ...serverError, hold: meHeld.promise }),
			'GET /cocktails': () => ok(MIXED),
			'GET /cocktails/2': () => ok(D1),
		})
		const store = createTestStore()
		// A stored account (e.g. a provisional login response) that claims
		// editor but was never confirmed by /me this session.
		store.dispatch(setCredentials({ user: editorUser }))
		expect(store.getState().session.account).toBe('unknown')
		watcher = watchForText('Secret Draft One')
		renderDetail(store, 2)

		// The draft payload has arrived, but /me has not settled.
		await waitFor(() => expect(draftQuery(store)?.status).toBe('fulfilled'))
		expect(store.getState().session.account).toBe('unknown')
		expect(screen.getByRole('status')).toHaveTextContent('Loading cocktail…')
		expect(watcher.seen).toBe(false)

		meHeld.resolve()

		expect(await screen.findByText('We couldn’t find that cocktail')).toBeInTheDocument()
		expect(store.getState().session.account).toBe('unconfirmed')
		expect(store.getState().auth.user.editor).toBe(true)
		expect(watcher.seen).toBe(false)
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
	})

	it('never renders the draft for an unconfirmed account even when /me fails before the draft arrives', async () => {
		const draftHeld = deferred()
		mockServer({
			'GET /me': () => serverError,
			'GET /cocktails': () => ok(MIXED),
			'GET /cocktails/2': () => ({ ...ok(D1), hold: draftHeld.promise }),
		})
		const store = createTestStore()
		store.dispatch(setCredentials({ user: editorUser }))
		watcher = watchForText('Secret Draft One')
		renderDetail(store, 2)

		await waitFor(() => expect(store.getState().session.account).toBe('unconfirmed'))
		draftHeld.resolve()

		expect(await screen.findByText('We couldn’t find that cocktail')).toBeInTheDocument()
		expect(draftQuery(store).status).toBe('fulfilled')
		expect(watcher.seen).toBe(false)
	})

	it('shows not-found when the backend answers 404 to a non-editor', async () => {
		const plainUser = { ...editorUser, id: 31, username: 'pat', full_name: 'Pat Plain', editor: false }
		mockServer({
			'GET /me': () => ok(plainUser),
			'GET /cocktails': () => ok(PUBLIC_ONLY),
			'GET /cocktails/2': () => notFound,
		})
		const store = createTestStore()
		store.dispatch(accountConfirmed(plainUser))
		renderDetail(store, 2)

		expect(await screen.findByText('We couldn’t find that cocktail')).toBeInTheDocument()
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
	})

	it('renders a published cocktail for an anonymous visitor', async () => {
		mockServer({
			'GET /me': () => unauthorized,
			'GET /cocktails': () => ok(PUBLIC_ONLY),
			'GET /cocktails/1': () => ok(P1),
		})
		const store = createTestStore()
		renderDetail(store, 1)

		expect(await screen.findByRole('heading', { level: 1, name: 'Published One' })).toBeInTheDocument()
		await waitFor(() => expect(store.getState().session.account).toBe('anonymous'))
		expect(screen.getByRole('heading', { level: 1, name: 'Published One' })).toBeInTheDocument()
	})
})
