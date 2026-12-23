import { createEntityAdapter, createSelector } from '@reduxjs/toolkit'
import { apiSlice } from '../api/apiSlice'
import { unlessStale } from '../session/sessionSlice'

const cocktailsAdapter = createEntityAdapter()

const initialState = cocktailsAdapter.getInitialState()

// Cache tags (ai/editorial-controls-plan.md §3.2 "Cache tags", FE-1).
// Provider and invalidation sides were corrected together: before FE-1,
// getCocktails' tags were nested arrays (tag type undefined) and every
// mutation's id was undefined, a wildcard — the only reason the list ever
// refreshed. Fixing one side alone silently breaks list refresh.
//
// byId() uses Number() so an undefined id becomes NaN, which matches no
// tag, instead of undefined, which RTK treats as a wildcard.
export const COCKTAIL_LIST_TAG = { type: 'Cocktail', id: 'LIST' }
export const cocktailTag = (id) => ({ type: 'Cocktail', id: Number(id) })
// What any write to one cocktail invalidates: the list, plus that
// cocktail's own detail entry. FE-5's publish/unpublish reuse this.
export const cocktailWriteTags = (id) => [COCKTAIL_LIST_TAG, cocktailTag(id)]

export const cocktailsApi = apiSlice.injectEndpoints({
	endpoints: (builder) => ({
		getCocktails: builder.query({
			query: () => `/cocktails`,
			transformResponse: (res) => {
				return cocktailsAdapter.setAll(initialState, res)
			},
			providesTags: (result) =>
				result?.ids ? [COCKTAIL_LIST_TAG, ...result.ids.map(cocktailTag)] : [COCKTAIL_LIST_TAG],
		}),
		getCocktail: builder.query({
			query: (id) => `/cocktails/${id}`,
			// arg IS the id. 'Like' stays so deleteCocktail's 'Like'
			// invalidation keeps a target.
			providesTags: (result, error, arg) => [cocktailTag(arg), 'Like'],
		}),
		addNewCocktail: builder.mutation({
			query: (body) => ({
				url: `/cocktails`,
				method: 'POST',
				body,
			}),
			invalidatesTags: unlessStale([COCKTAIL_LIST_TAG]),
		}),
		// ({ id, body }): the id is explicit, so the URL and the invalidated
		// detail tag are always the real cocktail.
		editCocktail: builder.mutation({
			query: ({ id, body }) => ({
				url: `/cocktails/${id}`,
				method: 'PATCH',
				body,
			}),
			invalidatesTags: unlessStale((result, error, { id }) => cocktailWriteTags(id)),
		}),
		deleteCocktail: builder.mutation({
			query: (id) => ({
				url: `/cocktails/${id}`,
				method: 'DELETE',
			}),
			invalidatesTags: unlessStale((result, error, id) => [...cocktailWriteTags(id), 'Like']),
		}),
	}),
})

export const {
	useGetCocktailsQuery,
	useGetCocktailQuery,
	useAddNewCocktailMutation,
	useEditCocktailMutation,
	useDeleteCocktailMutation,
} = cocktailsApi

//Calling the endpoint with `select(someArg)` will generate a selector function that will return the query result for a query with such parameter.
//cocktails data is fetched in CocktailsContainer component using useGetCocktailsQuery hook
export const selectGetCocktailsQueryResult =
	cocktailsApi.endpoints.getCocktails.select()

// generate memoized selector with `createSelector` from `reselect` library
export const selectCocktailsData = createSelector(
	selectGetCocktailsQueryResult,
	(cocktailsResult) => cocktailsResult.data
)

export const { selectAll: selectAllCocktails, selectById: selectCocktailById } =
	cocktailsAdapter.getSelectors(
		(state) => selectCocktailsData(state) ?? initialState
	)

// Shared deterministic ranking: likes_count desc, then created_at desc,
// then id asc. Established in ai/v1-redesign-plan.md PR9 for Home's Hero/
// PopularCocktails; reused as-is for PR10's CategoryDetail so a cocktail's
// position never depends on which screen is ranking it. created_at is a
// real, already-existing column (confirmed via db/schema.rb) that just
// wasn't serialized until PR9 — exposed in CocktailSerializer specifically
// so this tie-break is possible, not invented client-side from nothing.
// A missing likes_count counts as 0 (the API always sends an integer; this
// only keeps the comparator consistent).
function byLikesThenRecency(a, b) {
	const likesA = a.likes_count ?? 0
	const likesB = b.likes_count ?? 0
	if (likesB !== likesA) return likesB - likesA
	const byDate = new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
	if (byDate !== 0) return byDate
	return a.id - b.id
}

// selectAllCocktails already reflects the FULL platform dataset, not a
// page of it — confirmed via CocktailsController#index, which has no
// .limit/.page anywhere and render_collection never includes pagination
// meta — so every selector below is a genuine platform-wide view, not a
// partial one.
// Public discovery reads ONLY published cocktails (§3.2 "Public views read
// only published cocktails"). An editor's GET /cocktails also returns
// drafts (published_at null); they must never reach Hero, Popular, category
// counts or previews, the cocktail index or search. For non-editors this
// filter changes nothing: the backend already excludes drafts for them.
// selectAllCocktails stays unfiltered only for by-id lookups and FE-5's
// editor-only Drafts/All filter.
export const selectPublishedCocktails = createSelector(selectAllCocktails, (cocktails) =>
	cocktails.filter((cocktail) => cocktail.published_at != null)
)

export const selectCocktailsRankedByLikes = createSelector(selectPublishedCocktails, (cocktails) =>
	[...cocktails].sort(byLikesThenRecency)
)

// PR10: cocktails grouped by category id, each group pre-sorted by the
// same byLikesThenRecency ranking. This is the single source of truth for
// category membership/counts — both Home's CategoryIndex and
// CategoryDetail read from this instead of CategorySerializer's embedded
// `cocktails: [{id}, ...]` snapshot (CategorySerializer's `has_many
// :cocktails`), which is never invalidated when a cocktail is added,
// deleted, or moved to a different category (confirmed via the tag graph:
// none of addNewCocktail/editCocktail/deleteCocktail's invalidatesTags
// reference 'Category', and getCategories' own providesTags never
// overlap with 'Cocktail'/'Like' — so RTK Query has no reason to ever
// refetch it in response to a cocktail mutation). This selector instead
// derives purely from selectAllCocktails, which already recomputes
// correctly on every cocktail mutation (addNewCocktail/editCocktail/
// deleteCocktail already invalidate {Cocktail, LIST} today — that part
// was never broken, only which data consumers read from was). Category's
// own fields (name, definition, popular_drinks) are untouched by this —
// still sourced from categoriesSlice.
//
// Keyed by `cocktail.category.id`, a plain number from the API response
// (CocktailSerializer nests `category` via CategoryPreviewSerializer on
// every cocktail) — callers must look up with `Number(id)` since
// useParams()/URL values are always strings. Returns a Map rather than a
// plain object so an unmatched numeric id reliably reads back `undefined`
// (no risk of colliding with Object.prototype keys, and no silent
// string/number key mismatch like a plain object would allow).
export const selectCocktailsByCategoryId = createSelector(selectPublishedCocktails, (cocktails) => {
	const map = new Map()
	for (const cocktail of cocktails) {
		if (!cocktail.category) continue
		const id = cocktail.category.id
		const group = map.get(id)
		if (group) group.push(cocktail)
		else map.set(id, [cocktail])
	}
	for (const group of map.values()) group.sort(byLikesThenRecency)
	return map
})

// The single cocktail Hero features. Prefers the top-ranked cocktail that
// also has a usable photo (CocktailSerializer's `photo` is nil whenever
// no image is attached — confirmed via ImageAttachable) — scans forward
// through the ranking rather than only checking rank #1, so a highly-
// liked-but-photo-less cocktail doesn't silently win Hero's spot over a
// slightly-less-liked one that actually has an image. Falls back to the
// overall #1 (photo or not) if nothing in the dataset has a photo at
// all — CocktailImage already renders a graceful "Photo coming soon"
// fallback in that case, same as everywhere else it's used. Returns
// undefined on a genuinely empty dataset — Hero must handle that, not
// this selector.
export const selectFeaturedCocktail = createSelector(selectCocktailsRankedByLikes, (ranked) => {
	if (ranked.length === 0) return undefined
	return ranked.find((c) => c.photo) ?? ranked[0]
})
