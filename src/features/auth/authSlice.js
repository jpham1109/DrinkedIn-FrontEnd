import { createSelector, createSlice } from '@reduxjs/toolkit'
import { apiSlice } from '../api/apiSlice'
import { accountConfirmed, accountSwitched, sessionBegan, sessionEnded, unlessStale } from '../session/sessionSlice'

export const authApi = apiSlice.injectEndpoints({
	endpoints: (builder) => ({
		loginUser: builder.mutation({
			query: (credentials) => ({
				url: `/login`,
				method: 'POST',
				body: credentials,
			}),
		}),
		signupUser: builder.mutation({
			query: (body) => ({
				url: `/signup`,
				method: 'POST',
				body,
			}),
			// No invalidatesTags (FE-1): the signup handler starts a new
			// session, which resets the whole API cache and hydrates the
			// account through a fresh GET /me (decisions.md #38 item 10).
			// Invalidating 'User' as well fired a second, redundant /me.
		}),
		getUser: builder.query({
			query: () => ({
				url: `/me`,
				method: 'GET',
			}),
			providesTags: ['User'],
		}),
		updateUser: builder.mutation({
			query: (formData) => ({
				url: `/me`,
				method: 'PATCH',
				body: formData,
			}),
			// arg is FormData, so arg.id is undefined: a wildcard on 'User'
			// that refetches /me, whose result then replaces the stored
			// account. Never for an obsolete (STALE_SESSION) response.
			invalidatesTags: unlessStale((result, error, arg) => [{ type: 'User', id: arg.id }]),
		}),
		// This needs to be worked on
		deleteUser: builder.mutation({
			query: (id) => ({
				url: `/users/${id}`,
				method: 'DELETE',
			}),
			invalidatesTags: unlessStale((result, error, arg) => [{ type: 'User', id: arg.id }]),
		}),
		// Ends the Rails session (ai/auth-migration-plan.md PR 2). CSRF
		// token attachment happens globally via apiSlice.js's
		// prepareHeaders — nothing endpoint-specific needed here.
		//
		// No invalidatesTags (FE-1). A confirmed logout ends the session
		// (endSession in apiSlice.js), which resets the whole API cache:
		// stale authenticated data — the /me entry and any draft-bearing
		// cocktail data — is removed rather than refetched, and the mounted
		// useGetUserQuery() hooks re-subscribe to one fresh /me. A failed
		// logout still leaves the cached /me untouched for NavBar's own
		// forced /me check (fix/logout-csrf-reliability).
		logoutSession: builder.mutation({
			// keepalive: true — fetchBaseQuery spreads extra query-object
			// keys straight into the native fetch() call, so this is
			// forwarded correctly (confirmed against the installed RTK
			// Query source, not assumed). Without it, a hard navigation
			// (closing the tab, typing a new URL) while this DELETE is
			// still in flight lets the browser abort it before it ever
			// reaches the server — the Rails session stays alive even
			// though the client may already be mid-way through clearing
			// local auth state. keepalive only protects the *request*
			// surviving unload, not the *response* being read afterward
			// (moot anyway if the page is gone) — the value here is
			// making sure the server actually processes the logout.
			query: () => ({
				url: `/logout`,
				method: 'DELETE',
				keepalive: true,
			}),
		}),
	}),
})

export const {
	useLoginUserMutation,
	useSignupUserMutation,
	useGetUserQuery,
	useUpdateUserMutation,
	useDeleteUserMutation,
	useLogoutSessionMutation,
} = authApi

const initialState = {
	user: null,
}

export const authSlice = createSlice({
	name: 'auth',
	initialState,
	reducers: {
		// token is deliberately not accepted here (ai/auth-migration-plan.md
		// PR 5) — the backend stopped returning a jwt field once the
		// bearer-JWT frontend flow was fully retired (PR 3/4), and nothing
		// has read auth.token for authentication purposes since the
		// Authorization header injection was removed in PR 3.
		setCredentials: (state, action) => {
			state.user = action.payload.user
		},

		updateUserProfile: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			return {
				...state,
				user: {
					...state.user,
					...action.payload,
				},
			}
		},

		addUserCocktail: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			return {
				...state,
				user: {
					...state.user,
					cocktails: [...state.user.cocktails, action.payload],
				},
			}
		},

		addUsersLike: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			return {
				...state,
				user: {
					...state.user,
					likes: [...state.user.likes, action.payload],
				},
			}
		},

		deleteUsersLike: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			const updatedLikes = state.user.likes.filter(
				(like) => like.id !== action.payload
			)
			return {
				...state,
				user: {
					...state.user,
					likes: updatedLikes,
				},
			}
		},

		addUserToFollow: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			return {
				...state,
				user: {
					...state.user,
					followed_users: [...state.user.followed_users, action.payload],
				},
			}
		},

		deleteUserFollowed: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			//new array of followed users that does not include the user that was unfollowed
			const followedUsers = state.user.followed_users.filter(
				(follow) => follow.id !== action.payload
			)
			return {
				...state,
				user: {
					...state.user,
					followed_users: followedUsers,
				},
			}
		},

		deleteUsersFollower: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			// new array of followers that does not include the user that was removed from list of followers
			const followers = state.user.following_users.filter(
				(following) => following.id !== action.payload
			)
			return {
				...state,
				user: {
					...state.user,
					following_users: followers,
				},
			}
		},
		updateUsersCocktail: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			const cocktails = state.user.cocktails.map((cocktail) => {
				if (cocktail.id === action.payload.id) {
					return action.payload
				} else {
					return cocktail
				}
			})
			return {
				...state,
				user: {
					...state.user,
					cocktails: cocktails,
				},
			}
		},

		deleteUsersCocktail: (state, action) => {
			// No account (logged out, or between sessions): a late response
			// has nothing to apply to.
			if (!state.user) return state
			const updatedCocktailsCreated = state.user.cocktails.filter(
				(cocktail) => cocktail.id !== action.payload
			)
			return {
				...state,
				user: {
					...state.user,
					cocktails: updatedCocktailsCreated,
				},
			}
		},

		logoutUser: (state) => {
			return {
				...state,
				user: null,
			}
		},
	},
	extraReducers: (builder) => {
		builder
			// A new session: the provisional account (the login/signup
			// response, which omits an editor's drafts) or null. Not
			// authoritative until accountConfirmed.
			.addCase(sessionBegan, (state, action) => {
				state.user = action.payload?.user ?? null
			})
			.addCase(sessionEnded, (state) => {
				state.user = null
			})
			// GET /me for the current session REPLACES the stored account
			// (decisions.md #38 item 10), never merges into it.
			.addCase(accountConfirmed, (state, action) => {
				state.user = action.payload
			})
			.addCase(accountSwitched, (state, action) => {
				state.user = action.payload
			})
	},
})

export const {
	setCredentials,
	updateUserProfile,
	deleteUsersLike,
	logoutUser,
	addUserToFollow,
	deleteUserFollowed,
	deleteUsersFollower,
	addUsersLike,
	addUserCocktail,
	updateUsersCocktail,
	deleteUsersCocktail,
} = authSlice.actions

export default authSlice.reducer

const selectAuthState = (state) => state.auth
// User info
export const selectCurrentUser = createSelector(
	selectAuthState,
	(state) => state.user
)
export const selectCurrentUsersId = createSelector(
	selectCurrentUser,
	(user) => user?.id
)
// Select all the bars that the current user work for
export const selectCurrentUsersBars = createSelector(
	selectCurrentUser,
	(user) => user?.bars
)
// Select all the cocktails that the current user has created
export const selectCurrentUsersCocktails = createSelector(
	selectCurrentUser,
	(user) => user?.cocktails
)
// Select all the cocktails that the current user has liked
export const selectCurrentUsersLikes = createSelector(
	selectCurrentUser,
	(user) => user?.likes
)
// Select all the users that are following the current user
export const selectCurrentUsersFollowers = createSelector(
	selectCurrentUser,
	(user) => user?.following_users
)
// Select all the users that the current user is following
export const selectUsersFollowedByCurrentUser = createSelector(
	selectCurrentUser,
	(user) => user?.followed_users
)
