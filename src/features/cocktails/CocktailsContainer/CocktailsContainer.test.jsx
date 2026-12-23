import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Provider } from 'react-redux'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { apiSlice } from '../../api/apiSlice'
import authReducer from '../../auth/authSlice'
import csrfReducer from '../../csrf/csrfSlice'
import sessionReducer, { accountConfirmed } from '../../session/sessionSlice'
import { AuthGateProvider } from '../../../components/design-system/AuthGate'
import CocktailsContainer from './CocktailsContainer'

// FE-1 (ai/editorial-controls-plan.md §3.2): the /cocktails index and its
// search read only published cocktails, even in an editor session whose
// GET /cocktails includes drafts. Sorting is unchanged by FE-1.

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

function renderContainer({ cocktails, user = editorUser }) {
	mockServer({
		'GET /me': () => ok(user),
		'GET /cocktails': () => ok(cocktails),
	})
	const store = createTestStore()
	store.dispatch(accountConfirmed(user))
	const view = render(
		<Provider store={store}>
			<MemoryRouter initialEntries={['/cocktails']}>
				<AuthGateProvider>
					<CocktailsContainer />
				</AuthGateProvider>
			</MemoryRouter>
		</Provider>
	)
	return { store, ...view }
}

const cardTitles = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)

describe('CocktailsContainer — published-only index', () => {
	it('counts and lists only published cocktails for an editor with mixed data', async () => {
		renderContainer({ cocktails: MIXED })

		expect(await screen.findByText('3 cocktails')).toBeInTheDocument()
		expect(cardTitles()).toEqual(['Published One', 'Published Two', 'Published Three'])
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
	})

	it('searching for a draft name shows the no-match state', async () => {
		renderContainer({ cocktails: MIXED })
		await screen.findByText('3 cocktails')

		await userEvent.type(screen.getByLabelText(/search cocktails/i), 'Secret Draft One')

		expect(await screen.findByText('Nothing matches “Secret Draft One”')).toBeInTheDocument()
		expect(screen.getByText('0 results for “Secret Draft One”')).toBeInTheDocument()
		expect(screen.queryAllByRole('article')).toHaveLength(0)
		expect(screen.queryByRole('link', { name: /secret draft/i })).not.toBeInTheDocument()
	})

	it('a drafts-only response shows the catalog-empty state', async () => {
		renderContainer({ cocktails: [D1, D2] })

		expect(await screen.findByText('No cocktails yet')).toBeInTheDocument()
		expect(document.body.innerHTML).not.toMatch(/Secret Draft/)
		expect(screen.queryByText(/\d+ cocktails/)).not.toBeInTheDocument()
	})

	it('keeps the pre-FE-1 "Most liked" order: likes_count desc, ties in API order', async () => {
		const sortFixture = [
			cocktail({ id: 31, name: 'Two likes', likes: 2, cat: CAT1, created: '2026-01-01T00:00:00Z' }),
			cocktail({ id: 32, name: 'Ten likes', likes: 10, cat: CAT1, created: '2026-01-02T00:00:00Z' }),
			cocktail({ id: 33, name: 'Five likes A', likes: 5, cat: CAT1, created: '2026-01-03T00:00:00Z' }),
			cocktail({ id: 34, name: 'Zero likes', likes: 0, cat: CAT1, created: '2026-01-04T00:00:00Z' }),
			cocktail({ id: 35, name: 'Five likes B', likes: 5, cat: CAT1, created: '2026-01-05T00:00:00Z' }),
		]
		renderContainer({ cocktails: sortFixture })
		await screen.findByText('5 cocktails')

		expect(within(screen.getByRole('group', { name: /sort cocktails/i })).getByRole('button', { name: /most liked/i })).toHaveAttribute(
			'aria-pressed',
			'true'
		)
		// Ties keep the API order (stable sort), not the recency tie-break
		// Home uses: 'Five likes A' before 'Five likes B'.
		expect(cardTitles()).toEqual(['Ten likes', 'Five likes A', 'Five likes B', 'Two likes', 'Zero likes'])

		await userEvent.click(screen.getByRole('button', { name: /a–z/i }))
		await waitFor(() =>
			expect(cardTitles()).toEqual(['Five likes A', 'Five likes B', 'Ten likes', 'Two likes', 'Zero likes'])
		)
	})
})
