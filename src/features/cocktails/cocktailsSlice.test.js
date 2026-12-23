import { waitFor } from '@testing-library/react'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../api/apiSlice'
import authReducer from '../auth/authSlice'
import csrfReducer from '../csrf/csrfSlice'
import sessionReducer, { sessionBegan } from '../session/sessionSlice'
import { categoriesApi } from '../categories/categoriesSlice'
import { likesApi } from '../likes/likesSlice'
import {
	cocktailsApi,
	selectAllCocktails,
	selectCocktailsByCategoryId,
	selectCocktailsRankedByLikes,
	selectFeaturedCocktail,
	selectPublishedCocktails,
} from './cocktailsSlice'

// FE-1 (ai/editorial-controls-plan.md §3.2 "Cache tags" and "Public views
// read only published cocktails"): selector output over mixed
// draft/published data, the tag graph, and exactly-one-refetch per
// mutation. Real store and real apiSlice; only global.fetch is mocked.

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

// Duck-typed Response, same shape as Signup.test.jsx's helper.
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

function deferred() {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

// The base URL is REACT_APP_BACKEND_URL, which may be unset under Jest
// (it then stringifies to "undefined"); strip whatever prefix precedes the
// API path so routes are matched on the real endpoint path only.
function apiPath(url) {
	return new URL(url, 'http://localhost').pathname.replace(/^\/undefined(?=\/)/, '')
}

// handlers: { 'GET /cocktails': entry | () => entry }, exact method+path.
// entry: { status, body, hold?: Promise }. Unknown routes answer 404.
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
	return {
		handlers,
		calls,
		count: (key) => calls.filter((c) => c === key).length,
	}
}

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

const CATEGORIES = [
	{ ...CAT1, cocktails: [{ id: 1 }, { id: 2 }] },
	{ ...CAT2, cocktails: [{ id: 3 }, { id: 4 }] },
	{ ...CAT3, cocktails: [{ id: 5 }] },
	{ id: 4, name: 'Orphan', definition: 'Internal', cocktails: [] },
]

const ok = (data, status = 200) => ({ status, body: { data } })

async function loadCocktails(cocktails) {
	const server = mockServer({ 'GET /cocktails': () => ok(cocktails) })
	const store = createTestStore()
	const subscription = store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
	await subscription
	return { store, server, subscription }
}

const ids = (list) => list.map((c) => c.id)
const mapIds = (map) => [...map.entries()].map(([k, v]) => [k, ids(v)])

function publicView(state) {
	return {
		published: ids(selectPublishedCocktails(state)),
		ranked: ids(selectCocktailsRankedByLikes(state)),
		featured: selectFeaturedCocktail(state)?.id,
		byCategory: mapIds(selectCocktailsByCategoryId(state)),
	}
}

describe('public selectors over mixed draft/published data', () => {
	it('exclude drafts from every public selector, but selectAllCocktails keeps them', async () => {
		const { store } = await loadCocktails(MIXED)
		const state = store.getState()

		expect(ids(selectPublishedCocktails(state))).toEqual([1, 3, 4])
		expect(ids(selectCocktailsRankedByLikes(state))).toEqual([1, 3, 4])
		// p1 is top-ranked but has no photo; p2 is the first ranked with one.
		// d1 (99 likes, with a photo) would win if it leaked.
		expect(selectFeaturedCocktail(state).id).toBe(3)

		const byCategory = selectCocktailsByCategoryId(state)
		expect(ids(byCategory.get(1))).toEqual([1])
		expect(ids(byCategory.get(2))).toEqual([3, 4])
		expect(byCategory.get(3)).toBeUndefined()

		expect(selectAllCocktails(state)).toHaveLength(5)
	})

	it('give identical output for MIXED (editor) and PUBLIC_ONLY (non-editor) responses', async () => {
		const { store: mixedStore } = await loadCocktails(MIXED)
		const { store: publicStore } = await loadCocktails(PUBLIC_ONLY)
		expect(publicView(mixedStore.getState())).toEqual(publicView(publicStore.getState()))
	})
})

describe('ranking (byLikesThenRecency)', () => {
	it('is deterministic when every likes_count is 0: newest first, then lowest id', async () => {
		const zeros = [
			cocktail({ id: 10, name: 'A', likes: 0, cat: CAT1, created: '2026-01-01T00:00:00Z' }),
			cocktail({ id: 12, name: 'B', likes: 0, cat: CAT1, created: '2026-03-01T00:00:00Z' }),
			cocktail({ id: 11, name: 'C', likes: 0, cat: CAT1, created: '2026-03-01T00:00:00Z' }),
			cocktail({ id: 13, name: 'D', likes: 0, cat: CAT1, created: '2026-02-01T00:00:00Z' }),
		]
		const { store } = await loadCocktails(zeros)
		expect(ids(selectCocktailsRankedByLikes(store.getState()))).toEqual([11, 12, 13, 10])

		const { store: reversed } = await loadCocktails([...zeros].reverse())
		expect(ids(selectCocktailsRankedByLikes(reversed.getState()))).toEqual([11, 12, 13, 10])
	})

	it('treats a missing likes_count as 0 (no NaN ordering)', async () => {
		const missing = cocktail({ id: 21, name: 'Missing', likes: 0, cat: CAT1, created: '2026-05-01T00:00:00Z' })
		delete missing.likes_count
		const list = [
			cocktail({ id: 20, name: 'Zero old', likes: 0, cat: CAT1, created: '2026-01-01T00:00:00Z' }),
			missing,
			cocktail({ id: 22, name: 'One', likes: 1, cat: CAT1, created: '2025-01-01T00:00:00Z' }),
			cocktail({ id: 23, name: 'Zero new', likes: 0, cat: CAT1, created: '2026-09-01T00:00:00Z' }),
		]
		const { store } = await loadCocktails(list)
		expect(ids(selectCocktailsRankedByLikes(store.getState()))).toEqual([22, 23, 21, 20])

		const { store: reversed } = await loadCocktails([...list].reverse())
		expect(ids(selectCocktailsRankedByLikes(reversed.getState()))).toEqual([22, 23, 21, 20])
	})
})

describe('provided cache tags', () => {
	it('registers flat Cocktail tags: LIST plus every id, and no undefined tag type', async () => {
		const { store } = await loadCocktails(MIXED)
		const provided = store.getState().api.provided

		expect(Object.keys(provided)).not.toContain('undefined')
		expect(Object.keys(provided.Cocktail).sort()).toEqual(['1', '2', '3', '4', '5', 'LIST'].sort())
	})

	it('registers flat Category tags: LIST plus every id', async () => {
		mockServer({ 'GET /categories': () => ok(CATEGORIES) })
		const store = createTestStore()
		await store.dispatch(categoriesApi.endpoints.getCategories.initiate())
		const provided = store.getState().api.provided

		expect(Object.keys(provided)).not.toContain('undefined')
		expect(Object.keys(provided.Category).sort()).toEqual(['1', '2', '3', '4', 'LIST'].sort())
	})
})

function listQuery(store) {
	return cocktailsApi.endpoints.getCocktails.select()(store.getState())
}
function detailQuery(store, id) {
	return cocktailsApi.endpoints.getCocktail.select(id)(store.getState())
}

async function waitForSettled(store, server, key, expected) {
	await waitFor(() => expect(server.count(key)).toBe(expected))
	await waitFor(() => expect(listQuery(store).status).toBe('fulfilled'))
}

describe('exactly one GET /cocktails refetch per successful mutation', () => {
	async function setup(extraHandlers) {
		const server = mockServer({
			'GET /cocktails': () => ok(MIXED),
			'GET /cocktails/1': () => ok(P1),
			...extraHandlers,
		})
		const store = createTestStore()
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
		expect(server.count('GET /cocktails')).toBe(1)
		return { store, server }
	}

	it('addNewCocktail (FormData)', async () => {
		const { store, server } = await setup({ 'POST /cocktails': () => ok({ ...P1, id: 9 }, 201) })
		const body = new FormData()
		body.append('name', 'New one')
		await store.dispatch(cocktailsApi.endpoints.addNewCocktail.initiate(body)).unwrap()

		await waitForSettled(store, server, 'GET /cocktails', 2)
		expect(server.count('GET /cocktails')).toBe(2)
	})

	it('editCocktail({ id, body }) PATCHes /cocktails/<id> and refetches the list and that detail entry', async () => {
		const { store, server } = await setup({ 'PATCH /cocktails/1': () => ok({ ...P1, name: 'Renamed' }) })
		await store.dispatch(cocktailsApi.endpoints.getCocktail.initiate(1))
		expect(server.count('GET /cocktails/1')).toBe(1)

		const body = new FormData()
		body.append('name', 'Renamed')
		await store.dispatch(cocktailsApi.endpoints.editCocktail.initiate({ id: 1, body })).unwrap()

		expect(server.count('PATCH /cocktails/1')).toBe(1)
		await waitForSettled(store, server, 'GET /cocktails', 2)
		await waitFor(() => expect(server.count('GET /cocktails/1')).toBe(2))
		await waitFor(() => expect(detailQuery(store, 1).status).toBe('fulfilled'))
		expect(server.count('GET /cocktails')).toBe(2)
	})

	it('deleteCocktail(id)', async () => {
		const { store, server } = await setup({ 'DELETE /cocktails/1': () => ({ status: 204, body: null }) })
		await store.dispatch(cocktailsApi.endpoints.deleteCocktail.initiate(1)).unwrap()

		expect(server.count('DELETE /cocktails/1')).toBe(1)
		await waitForSettled(store, server, 'GET /cocktails', 2)
		expect(server.count('GET /cocktails')).toBe(2)
	})

	it('addNewLike({ liker_id, liked_cocktail_id }) refetches the list and the liked cocktail detail', async () => {
		const { store, server } = await setup({
			'POST /likes': () => ok({ id: 77, liker_id: 30, liked_cocktail_id: 1 }, 201),
		})
		await store.dispatch(cocktailsApi.endpoints.getCocktail.initiate(1))

		await store.dispatch(likesApi.endpoints.addNewLike.initiate({ liker_id: 30, liked_cocktail_id: 1 })).unwrap()

		await waitForSettled(store, server, 'GET /cocktails', 2)
		await waitFor(() => expect(server.count('GET /cocktails/1')).toBe(2))
		await waitFor(() => expect(detailQuery(store, 1).status).toBe('fulfilled'))
		expect(server.count('GET /cocktails')).toBe(2)
	})

	it('deleteLike({ id, cocktailId }) DELETEs /likes/<id> and refetches the list and that detail', async () => {
		const { store, server } = await setup({ 'DELETE /likes/77': () => ({ status: 204, body: null }) })
		await store.dispatch(cocktailsApi.endpoints.getCocktail.initiate(1))

		await store.dispatch(likesApi.endpoints.deleteLike.initiate({ id: 77, cocktailId: 1 })).unwrap()

		expect(server.count('DELETE /likes/77')).toBe(1)
		await waitForSettled(store, server, 'GET /cocktails', 2)
		await waitFor(() => expect(server.count('GET /cocktails/1')).toBe(2))
		await waitFor(() => expect(detailQuery(store, 1).status).toBe('fulfilled'))
		expect(server.count('GET /cocktails')).toBe(2)
	})
})

describe('a mutation answered after a session change', () => {
	it('rejects with STALE_SESSION and invalidates nothing', async () => {
		const held = deferred()
		const server = mockServer({
			'GET /cocktails': () => ok(MIXED),
			'PATCH /cocktails/1': () => ({ ...ok({ ...P1, name: 'Renamed' }), hold: held.promise }),
		})
		const store = createTestStore()
		await store.dispatch(cocktailsApi.endpoints.getCocktails.initiate())
		expect(server.count('GET /cocktails')).toBe(1)

		const body = new FormData()
		body.append('name', 'Renamed')
		const mutation = store.dispatch(cocktailsApi.endpoints.editCocktail.initiate({ id: 1, body }))
		await waitFor(() => expect(server.count('PATCH /cocktails/1')).toBe(1))

		// Epoch bump only, no resetApiState: the list entry survives, so an
		// invalidation would visibly refetch it.
		store.dispatch(sessionBegan({ user: null }))
		held.resolve()

		await expect(mutation.unwrap()).rejects.toEqual({ status: 'STALE_SESSION' })
		expect(listQuery(store).status).toBe('fulfilled')
		expect(server.count('GET /cocktails')).toBe(1)
	})
})
