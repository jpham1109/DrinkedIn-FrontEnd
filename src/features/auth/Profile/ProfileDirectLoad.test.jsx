import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Provider } from 'react-redux'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../../api/apiSlice'
import authReducer from '../authSlice'
import csrfReducer from '../../csrf/csrfSlice'
import sessionReducer, { accountConfirmed } from '../../session/sessionSlice'
import { AuthGateProvider } from '../../../components/design-system/AuthGate'
import Profile from './Profile'

// FE-1 acceptance "Profile renders on a direct load"
// (ai/editorial-controls-plan.md §4): with an empty API cache (no startup
// prefetch, e.g. after a session reset), Profile subscribes to GET
// /cocktails itself and its cards render once that resolves.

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
const P2 = cocktail({
	id: 3,
	name: 'Published Two',
	likes: 0,
	cat: CAT2,
	photo: 'https://example.com/p2.jpg',
	created: '2026-03-01T00:00:00Z',
})
const P3 = cocktail({ id: 4, name: 'Published Three', likes: 0, cat: CAT2, created: '2026-02-01T00:00:00Z' })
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

function deferred() {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

describe('Profile — direct load with an empty cache', () => {
	it('fetches GET /cocktails itself and renders the created and liked p1 card', async () => {
		const user = {
			...editorUser,
			editor: false,
			bartender: true,
			cocktails: [{ id: 1, name: 'Published One' }],
			likes: [{ id: 55, liker_id: 30, liked_cocktail_id: 1 }],
		}
		const listHeld = deferred()
		const server = mockServer({
			'GET /me': () => ok(user),
			'GET /cocktails': () => ({ ...ok(PUBLIC_ONLY), hold: listHeld.promise }),
		})
		const store = createTestStore()
		store.dispatch(accountConfirmed(user))
		expect(store.getState().api.queries).toEqual({})

		render(
			<Provider store={store}>
				<MemoryRouter>
					<AuthGateProvider>
						<Profile />
					</AuthGateProvider>
				</MemoryRouter>
			</Provider>
		)

		await waitFor(() => expect(server.count('GET /cocktails')).toBe(1))
		expect(screen.queryByRole('heading', { level: 3, name: 'Published One' })).not.toBeInTheDocument()

		listHeld.resolve()

		// Creations tab (default).
		expect(await screen.findByRole('heading', { level: 3, name: 'Published One' })).toBeInTheDocument()

		// Liked tab.
		await userEvent.click(screen.getByRole('tab', { name: /liked/i }))
		const likedPanel = await screen.findByRole('tabpanel', { name: /liked/i })
		expect(within(likedPanel).getByRole('heading', { level: 3, name: 'Published One' })).toBeInTheDocument()
		expect(within(likedPanel).getByRole('button', { name: /^like published one/i })).toHaveAttribute(
			'aria-pressed',
			'true'
		)
		expect(server.count('GET /cocktails')).toBe(1)
	})
})
