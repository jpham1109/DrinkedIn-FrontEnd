import { apiSlice } from '../api/apiSlice'
import { COCKTAIL_LIST_TAG, cocktailTag } from '../cocktails/cocktailsSlice'
import { unlessStale } from '../session/sessionSlice'

// Liking changes the cocktail's likes_count, so both mutations refresh the
// list and the liked cocktail's own detail entry: exactly one /cocktails
// refetch each (RTK collects every matching query once per invalidation).
export const likesApi = apiSlice.injectEndpoints({
	endpoints: (builder) => ({
		addNewLike: builder.mutation({
			query: (body) => ({
				url: `/likes`,
				method: 'POST',
				body,
			}),
			invalidatesTags: unlessStale((result, error, arg) => [
				COCKTAIL_LIST_TAG,
				cocktailTag(arg?.liked_cocktail_id),
			]),
		}),
		// ({ id, cocktailId }): DELETE /likes/:id returns 204 with no body,
		// so the liked cocktail's id has to come from the caller.
		deleteLike: builder.mutation({
			query: ({ id }) => ({
				url: `/likes/${id}`,
				method: 'DELETE',
			}),
			invalidatesTags: unlessStale((result, error, arg) => [
				COCKTAIL_LIST_TAG,
				cocktailTag(arg?.cocktailId),
			]),
		}),
	}),
})

export const { useAddNewLikeMutation, useDeleteLikeMutation } = likesApi
