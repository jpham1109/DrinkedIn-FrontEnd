import { render, screen, waitFor, within } from '@testing-library/react'
import { Provider } from 'react-redux'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../../features/api/apiSlice'
import authReducer from '../../features/auth/authSlice'
import csrfReducer from '../../features/csrf/csrfSlice'
import sessionReducer, { accountConfirmed } from '../../features/session/sessionSlice'
import { AuthGateProvider } from '../design-system/AuthGate'
import Home from './Home'

// FE-1 (ai/editorial-controls-plan.md §3.2, §6 "Public-discovery
// regression"): Home's Hero, Popular and category index read only
// published cocktails, in an editor session with mixed data, and an
// anonymous visitor's output is exactly the fixture's public view.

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

function renderHome(store) {
	return render(
		<Provider store={store}>
			<MemoryRouter>
				<AuthGateProvider>
					<Home />
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
}

async function waitForHomeData() {
	const popular = screen.getByRole('region', { name: /drinks people are loving/i })
	const categories = screen.getByRole('region', { name: /find a collection you like/i })
	await waitFor(() => expect(within(popular).getAllByRole('heading', { level: 3 }).length).toBeGreaterThan(0))
	await waitFor(() => expect(within(categories).getAllByRole('link').length).toBeGreaterThan(0))
	return { popular, categories }
}

function heroFeaturedName() {
	// The "On the bar tonight:" span holds the featured cocktail's link.
	return within(screen.getByText(/on the bar tonight/i)).getByRole('link').textContent
}

function categoryRows(categoriesRegion) {
	return within(categoriesRegion)
		.getAllByRole('link')
		.map((link) => link.textContent.replace(/\s+/g, ' ').trim())
}

describe('Home — published-only public discovery', () => {
	it('shows no draft anywhere in an editor session with mixed data', async () => {
		mockServer({
			'GET /me': () => ok(editorUser),
			'GET /cocktails': () => ok(MIXED),
			'GET /categories': () => ok(CATEGORIES),
		})
		const store = createTestStore()
		store.dispatch(accountConfirmed(editorUser))
		renderHome(store)

		const { popular, categories } = await waitForHomeData()

		expect(store.getState().session.account).toBe('confirmed')
		// Drafts are in the cache (the editor's list) but nowhere on the page.
		expect(store.getState().api.queries['getCocktails(undefined)'].data.ids).toContain(2)
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)

		expect(heroFeaturedName()).toBe('Published Two')
		expect(within(popular).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
			'Published One',
			'Published Three',
		])
		expect(categoryRows(categories)).toEqual(['Classics1 drinks', 'Tiki2 drinks', 'Sours0 drinks'])
		expect(within(categories).queryByText('Orphan')).not.toBeInTheDocument()
	})

	it('renders exactly the public fixture for an anonymous visitor', async () => {
		const server = mockServer({
			'GET /me': () => unauthorized,
			'GET /cocktails': () => ok(PUBLIC_ONLY),
			'GET /categories': () => ok(CATEGORIES.map((c) => ({ ...c, cocktails: c.cocktails.filter((x) => x.id !== 2 && x.id !== 5) }))),
		})
		const store = createTestStore()
		renderHome(store)

		const { popular, categories } = await waitForHomeData()
		await waitFor(() => expect(store.getState().session.account).toBe('anonymous'))

		expect(heroFeaturedName()).toBe('Published Two')
		expect(within(popular).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
			'Published One',
			'Published Three',
		])
		expect(categoryRows(categories)).toEqual(['Classics1 drinks', 'Tiki2 drinks', 'Sours0 drinks'])
		expect(within(categories).queryByText('Orphan')).not.toBeInTheDocument()
		// Anonymous load: one /me, no reset loop.
		expect(server.count('GET /me')).toBe(1)
		expect(await screen.findByRole('region', { name: /keep a list of what to drink next/i })).toBeInTheDocument()
	})
})
