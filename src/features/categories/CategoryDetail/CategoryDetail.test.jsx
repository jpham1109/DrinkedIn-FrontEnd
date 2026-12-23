import { render, screen, within } from '@testing-library/react'
import { Provider } from 'react-redux'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../../api/apiSlice'
import authReducer from '../../auth/authSlice'
import csrfReducer from '../../csrf/csrfSlice'
import sessionReducer, { accountConfirmed } from '../../session/sessionSlice'
import { AuthGateProvider } from '../../../components/design-system/AuthGate'
import CategoryDetail from './CategoryDetail'

// FE-1 (ai/editorial-controls-plan.md §3.2): a category page and its
// "Keep browsing" counts read only published cocktails, in an editor
// session whose GET /cocktails includes drafts.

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

// Embedded snapshots deliberately include the drafts: counts must not
// come from them.
const CATEGORIES = [
	{ ...CAT1, cocktails: [{ id: 1 }, { id: 2 }] },
	{ ...CAT2, cocktails: [{ id: 3 }, { id: 4 }] },
	{ ...CAT3, cocktails: [{ id: 5 }] },
	{ id: 4, name: 'Orphan', definition: 'Internal', cocktails: [] },
]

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

function renderCategory(id) {
	mockServer({
		'GET /me': () => ok(editorUser),
		'GET /cocktails': () => ok(MIXED),
		'GET /categories': () => ok(CATEGORIES),
	})
	const store = createTestStore()
	store.dispatch(accountConfirmed(editorUser))
	const view = render(
		<Provider store={store}>
			<MemoryRouter initialEntries={[`/categories/${id}`]}>
				<AuthGateProvider>
					<Routes>
						<Route path="/categories/:id" element={<CategoryDetail />} />
					</Routes>
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
	return { store, ...view }
}

function moreCategoryRows() {
	const nav = screen.getByRole('navigation', { name: /keep browsing/i })
	return within(nav)
		.getAllByRole('link')
		.map((link) => link.textContent.replace(/\s+/g, ' ').trim())
}

describe('CategoryDetail — published-only membership', () => {
	it('a category whose only cocktail is a draft shows the empty state', async () => {
		renderCategory(3)

		expect(await screen.findByRole('heading', { level: 1, name: 'Sours' })).toBeInTheDocument()
		expect(screen.getByText('No sours cocktails yet')).toBeInTheDocument()
		expect(screen.getByText('0 cocktails')).toBeInTheDocument()
		expect(screen.queryAllByRole('article')).toHaveLength(0)
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
		expect(moreCategoryRows()).toEqual(['Classics1 cocktail', 'Tiki2 cocktails'])
	})

	it('a category with a published cocktail and a draft lists only the published one', async () => {
		renderCategory(1)

		expect(await screen.findByRole('heading', { level: 1, name: 'Classics' })).toBeInTheDocument()
		expect(await screen.findByRole('heading', { level: 3, name: 'Published One' })).toBeInTheDocument()
		expect(screen.getAllByRole('article')).toHaveLength(1)
		expect(screen.getByText('1 cocktail')).toBeInTheDocument()
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
		// Orphan is excluded; Sours' only cocktail is a draft.
		expect(moreCategoryRows()).toEqual(['Tiki2 cocktails', 'Sours0 cocktails'])
	})
})
