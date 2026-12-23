import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Provider } from 'react-redux'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../api/apiSlice'
import authReducer from '../auth/authSlice'
import csrfReducer from '../csrf/csrfSlice'
import sessionReducer, { accountConfirmed, sessionBegan } from '../session/sessionSlice'
import { AuthGateProvider } from '../../components/design-system/AuthGate'
import CocktailCard from './CocktailCard/CocktailCard'

// FE-1 (ai/editorial-controls-plan.md §3.2): useLikeCocktail, exercised
// through the real CocktailCard. The count is the server's refetched
// likes_count (no client +1), the heart follows the stored account, and a
// response from a previous session is never applied.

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

const plainUser = { ...editorUser, id: 30, editor: false }

async function renderCard({ user, handlers }) {
	const server = mockServer({ 'GET /me': () => ok(user), ...handlers })
	const store = createTestStore()
	store.dispatch(accountConfirmed(user))
	render(
		<Provider store={store}>
			<MemoryRouter>
				<AuthGateProvider>
					<CocktailCard id={1} />
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
	// CocktailCard reads the list cache; something must subscribe to it,
	// as every screen that renders cards does.
	store.dispatch(apiSlice.endpoints.getCocktails.initiate())
	// requireAuth only runs the action once AuthGate's /me has settled.
	await waitFor(() => expect(store.getState().api.queries['getUser(undefined)']?.status).toBe('fulfilled'))
	await screen.findByRole('heading', { level: 3, name: 'Published One' })
	return { store, server }
}

const likeButton = () => screen.getByRole('button', { name: /^like published one/i })
const mutationsPending = (store) =>
	Object.values(store.getState().api.mutations).some((m) => m.status === 'pending')

describe('useLikeCocktail', () => {
	it('liking refetches the list exactly once and shows the server count, not a client +1', async () => {
		let list = [P1]
		const { store, server } = await renderCard({
			user: plainUser,
			handlers: {
				'GET /cocktails': () => ok(list),
				'POST /likes': () => {
					// The server's count moved by more than this like.
					list = [{ ...P1, likes_count: 9 }]
					return ok({ id: 77, liker_id: 30, liked_cocktail_id: 1 }, 201)
				},
			},
		})
		expect(likeButton()).toHaveAttribute('aria-label', 'Like Published One, 5 likes')
		expect(likeButton()).toHaveAttribute('aria-pressed', 'false')
		expect(server.count('GET /cocktails')).toBe(1)

		userEvent.click(likeButton())

		await waitFor(() => expect(likeButton()).toHaveAttribute('aria-label', 'Like Published One, 9 likes'))
		expect(likeButton()).toHaveAttribute('aria-pressed', 'true')
		await waitFor(() => expect(mutationsPending(store)).toBe(false))
		expect(server.count('POST /likes')).toBe(1)
		expect(server.count('GET /cocktails')).toBe(2)
		expect(store.getState().auth.user.likes).toEqual([{ id: 77, liker_id: 30, liked_cocktail_id: 1 }])
	})

	it('unliking calls DELETE /likes/<likeId>', async () => {
		const liked = { ...plainUser, likes: [{ id: 55, liker_id: 30, liked_cocktail_id: 1 }] }
		const { store, server } = await renderCard({
			user: liked,
			handlers: {
				'GET /cocktails': () => ok([P1]),
				'DELETE /likes/55': () => ({ status: 204, body: null }),
			},
		})
		expect(likeButton()).toHaveAttribute('aria-pressed', 'true')

		userEvent.click(likeButton())

		await waitFor(() => expect(likeButton()).toHaveAttribute('aria-pressed', 'false'))
		expect(server.count('DELETE /likes/55')).toBe(1)
		expect(store.getState().auth.user.likes).toEqual([])
		await waitFor(() => expect(server.count('GET /cocktails')).toBe(2))
	})

	it('the heart follows a replaced stored account without remounting', async () => {
		const userA = { ...plainUser, likes: [{ id: 55, liker_id: 30, liked_cocktail_id: 1 }] }
		const userB = { ...plainUser, id: 40, username: 'bea', full_name: 'Bea Other', likes: [] }
		const { store } = await renderCard({ user: userA, handlers: { 'GET /cocktails': () => ok([P1]) } })
		const button = likeButton()
		expect(button).toHaveAttribute('aria-pressed', 'true')

		act(() => {
			store.dispatch(accountConfirmed(userB))
		})

		await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'false'))
		expect(likeButton()).toBe(button)
	})

	it('a like response arriving after a session change is not applied and shows no error', async () => {
		const consoleError = jest.spyOn(console, 'error')
		try {
			const held = deferred()
			const { store, server } = await renderCard({
				user: plainUser,
				handlers: {
					'GET /cocktails': () => ok([P1]),
					'POST /likes': () => ({ ...ok({ id: 77, liker_id: 30, liked_cocktail_id: 1 }, 201), hold: held.promise }),
				},
			})

			userEvent.click(likeButton())
			await waitFor(() => expect(server.count('POST /likes')).toBe(1))

			// A new session starts with a provisional account (no reset, so
			// the card and its list entry stay mounted).
			act(() => {
				store.dispatch(sessionBegan({ user: { ...plainUser, likes: [] } }))
			})
			held.resolve()

			await waitFor(() => expect(mutationsPending(store)).toBe(false))
			expect(store.getState().auth.user.likes).toEqual([])
			expect(likeButton()).toHaveAttribute('aria-pressed', 'false')
			expect(server.count('GET /cocktails')).toBe(1)
			expect(consoleError.mock.calls.some((args) => String(args[0]).includes('Failed to like'))).toBe(false)
		} finally {
			consoleError.mockRestore()
		}
	})
})
