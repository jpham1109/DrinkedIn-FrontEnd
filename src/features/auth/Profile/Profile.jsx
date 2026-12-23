import React, { useCallback, useEffect, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Heart, Pencil, Trash2, UserRound, Users, Wine } from 'lucide-react'
import { Button, ButtonLink } from '../../../components/design-system/Button'
import { PersonIdentity } from '../../../components/design-system/Identity'
import { Overlay } from '../../../components/design-system/Overlay'
import { EmptyState } from '../../../components/design-system/States'
import { Tabs } from '../../../components/design-system/Tabs'
import { FollowButton } from '../../../components/design-system/Toggles'
import { cn } from '../../../util/cn'
import CocktailCard from '../../cocktails/CocktailCard/CocktailCard'
import {
	selectCocktailById,
	useDeleteCocktailMutation,
	useGetCocktailsQuery,
} from '../../cocktails/cocktailsSlice'
import { isStaleSessionError, selectIsConfirmedEditor, useSessionGuard } from '../../session/sessionSlice'
import { useDeleteFollowMutation } from '../../follows/followsSlice'
import { Error } from '../../../components/Error'
import ProfileInfo from '../ProfileInfo/ProfileInfo'
import {
	deleteUserFollowed,
	deleteUsersCocktail,
	deleteUsersFollower,
	selectCurrentUser,
	selectCurrentUsersCocktails,
	selectCurrentUsersFollowers,
	selectUsersFollowedByCurrentUser,
} from '../authSlice'

// Ported from Design/drinked-in-ui-redesign/components/profile/profile-view.tsx
// (ai/v1-redesign-plan.md PR8), restyled onto the V1 design system —
// first real wiring of Tabs.jsx anywhere in the app (already a complete
// WAI-ARIA tabs implementation, nothing to build there, just consume it).
const gridClass =
	'grid grid-cols-2 gap-x-4 gap-y-10 sm:gap-x-6 md:grid-cols-3 lg:grid-cols-4 lg:gap-x-8 lg:gap-y-12'

// Resolves a nested follower/followee identity (BartenderSerializer
// shape, embedded directly on the Follow entry by AccountSerializer —
// ai/v1-redesign-plan.md's privacy-first-user-discovery workstream,
// 2026-11-23) to the design system's PersonIdentity shape. No separate
// lookup: the public `/users` list cache this used to read via
// selectUserById no longer exists in this app at all.
//
// `person` can be undefined — a Follow entry whose other participant
// doesn't pass the backend's User.followable check (today, only a
// pre-existing/legacy row predating that check) is served with no
// nested identity key at all, not a null one. Returning null here, the
// same as the old cache-miss case, keeps that row invisible rather than
// rendering a broken/empty one; followingTab/followersTab below also
// exclude these from the tab's own count so the number shown always
// matches the rows actually rendered.
//
// `action` is a render-prop (not a pre-built node) so callers can use the
// resolved name (e.g. for an aria-label) without a second, duplicate
// lookup.
function PersonRow({ person, action }) {
	if (!person) return null

	const creator = {
		name: person.full_name || person.username,
		bar: undefined,
		location: person.location || undefined,
		avatarUrl: person.avatar || undefined,
	}

	return (
		<li className="flex items-center justify-between gap-4 border-b border-border py-4">
			<PersonIdentity person={creator} variant="full" />
			{action(creator)}
		</li>
	)
}

// currentUser.cocktails entries are {id}-only (UserSerializer's nested
// cocktail serializer only returns the id — confirmed by reading
// Backend/DrinkedIn_BackEnd/app/serializers/user_serializer.rb), so the
// real name/likes_count for the Delete button's aria-label and the
// confirm dialog has to come from the fully-populated cocktailsSlice
// cache (same selectCocktailById CocktailCard itself already uses), not
// from the thin currentUser.cocktails array entry directly.
//
// A draft, from the card to its Edit/Delete actions and their labels,
// exists only for an account GET /me has confirmed as an editor (FE-1),
// the same rule CocktailCard applies (selectVisibleCreation below).
function CreationRow({ cocktailId, onDelete }) {
	const cocktail = useSelector((state) => selectVisibleCreation(state, cocktailId))
	if (!cocktail) return null

	return (
		<li className="flex flex-col gap-3">
			<CocktailCard id={cocktailId} />
			<div className="flex flex-wrap gap-2 border-t border-border pt-3">
				<ButtonLink to={`/cocktails/${cocktailId}/edit`} variant="ghost" size="sm">
					<Pencil aria-hidden="true" />
					Edit
				</ButtonLink>
				<Button variant="ghost" size="sm" onClick={onDelete} aria-label={`Delete ${cocktail.name}`}>
					<Trash2 aria-hidden="true" />
					Delete
				</Button>
			</div>
		</li>
	)
}

// A creation the viewer may see: published, or a draft for a confirmed
// editor. Undefined otherwise (including while the account is checking,
// unconfirmed, or after editor rights were lost).
function selectVisibleCreation(state, cocktailId) {
	const cocktail = selectCocktailById(state, cocktailId)
	if (!cocktail) return undefined
	if (cocktail.published_at == null && !selectIsConfirmedEditor(state)) return undefined
	return cocktail
}

function PeopleList({ children }) {
	return (
		<ul className="m-0 grid list-none grid-cols-1 border-t border-border p-0 md:grid-cols-2 md:gap-x-10">
			{children}
		</ul>
	)
}

const Profile = () => {
	const currentUser = useSelector(selectCurrentUser)
	const dispatch = useDispatch()

	const [deleteCocktail] = useDeleteCocktailMutation()
	const [deleteFollow] = useDeleteFollowMutation()
	const beginGuard = useSessionGuard()

	// Profile subscribes to the cocktail list itself (§3.2, FE-1): its
	// Creations and Liked tabs look cocktails up by id from that cache, and
	// on a direct page load (or after a session reset) nothing else may
	// have loaded it.
	useGetCocktailsQuery()

	// Liked-tab snapshot (approved behavior, ai/v1-redesign-plan.md PR8,
	// decision #8): captured ONCE at mount from currentUser.likes — never
	// re-read from the live selector on every render. currentUser is
	// guaranteed non-null here (ProtectedRoute, App.jsx's route config,
	// never renders Profile otherwise — verified, not assumed), so this
	// lazy initializer always has real data the one time it runs. Each
	// card's own heart/count still updates live and immediately: that's
	// CocktailCard's own useLikeCocktail(id), completely independent of
	// this snapshot — unliking a cocktail here does NOT remove its card
	// from the list, matching v0's own explicit copy below. Revisiting
	// /profile (a fresh mount) re-derives the snapshot from current data.
	// Persists across tab switches for free: Tabs.jsx keeps all four tab
	// panels mounted (hidden via CSS, not unmounted), and this state lives
	// on Profile itself, one level above Tabs entirely.
	const [likedSnapshot] = useState(() => currentUser?.likes ?? [])

	const cocktailsCreated = useSelector(selectCurrentUsersCocktails)
	const followedUsers = useSelector(selectUsersFollowedByCurrentUser)
	const followers = useSelector(selectCurrentUsersFollowers)

	// AccountSerializer omits the nested followee entirely (never a null
	// one) for a Follow entry whose target fails User.followable — today,
	// only a pre-existing/legacy row. Filtering here, once, keeps the
	// tab's own count (followingTab.count below) matching exactly the
	// rows PersonRow actually renders, rather than counting an entry that
	// then silently renders nothing. following_users' nested follower is
	// never gated this way (see authSlice.js), so no filter is needed
	// there, but the same defensive check costs nothing and guards
	// against any future legacy state there too.
	const visibleFollowedUsers = followedUsers?.filter((follow) => follow.followee) ?? []
	const visibleFollowers = followers?.filter((follow) => follow.follower) ?? []

	// Pending destructive action, mirroring v0's own Pending union exactly
	// (profile-view.tsx) — a single shared confirm Overlay for both kinds,
	// per the approved decision to follow v0 exactly (delete-cocktail and
	// remove-follower only; unfollow and unlike are NOT confirm-gated,
	// matching v0's own scope).
	const [confirm, setConfirm] = useState(null)
	const [confirming, setConfirming] = useState(false)
	const [notice, setNotice] = useState('')
	// Per-row pending state for the (non-confirmed) Unfollow action, since
	// deleteFollow's own isLoading is shared across every row using this
	// one mutation hook instance — without this, clicking Unfollow on one
	// row would show every row's FollowButton as pending simultaneously.
	const [pendingFollowId, setPendingFollowId] = useState(null)

	// The delete dialog names its cocktail, so it follows the same draft
	// rule as CreationRow: it can't open on, or stay open over, a creation
	// the viewer may no longer see.
	const confirmCocktail = useSelector((state) =>
		confirm?.kind === 'delete' ? selectVisibleCreation(state, confirm.id) : undefined
	)
	const confirmTargetHidden = confirm?.kind === 'delete' && !confirmCocktail
	useEffect(() => {
		if (confirmTargetHidden && !confirming) setConfirm(null)
	}, [confirmTargetHidden, confirming])

	const handleUnfollow = useCallback(
		async (followedId) => {
			setPendingFollowId(followedId)
			const isCurrent = beginGuard()
			try {
				await deleteFollow(followedId).unwrap()
				if (!isCurrent()) return
				dispatch(deleteUserFollowed(followedId))
			} catch (requestError) {
				if (!isCurrent() || isStaleSessionError(requestError)) return
				console.error('Failed to unfollow:', requestError)
			} finally {
				setPendingFollowId(null)
			}
		},
		[beginGuard, deleteFollow, dispatch]
	)

	const runConfirm = useCallback(async () => {
		if (!confirm || confirmTargetHidden) return
		setConfirming(true)
		const isCurrent = beginGuard()
		try {
			if (confirm.kind === 'delete') {
				const deletedName = confirmCocktail?.name
				await deleteCocktail(confirm.id).unwrap()
				if (!isCurrent()) return
				dispatch(deleteUsersCocktail(confirm.id))
				setNotice(`${deletedName} was deleted.`)
			} else {
				await deleteFollow(confirm.id).unwrap()
				if (!isCurrent()) return
				dispatch(deleteUsersFollower(confirm.id))
				setNotice(`${confirm.name} was removed from your followers.`)
			}
			setConfirm(null)
		} catch (requestError) {
			// Obsolete (a session change since confirming): no error.
			if (!isCurrent() || isStaleSessionError(requestError)) return
			// Mutation failed — leave the item in place and the dialog open
			// rather than optimistically removing it or announcing success;
			// no dispatch, no notice. The ErrorState pattern isn't used here
			// (no per-mutation-failure UI exists in v0's own reference
			// either); the dialog simply stays open so the user can retry.
			console.error('Failed to confirm action:', requestError)
		} finally {
			setConfirming(false)
		}
	}, [beginGuard, confirm, confirmCocktail, confirmTargetHidden, deleteCocktail, deleteFollow, dispatch])

	const creationsTab = {
		id: 'creations',
		label: 'Creations',
		count: cocktailsCreated.length,
		content:
			cocktailsCreated.length === 0 ? (
				<EmptyState
					icon={<Wine />}
					title="No creations yet"
					description={
						currentUser.bartender
							? 'Recipes you add will be collected here, ready to edit whenever you tweak a spec.'
							: 'Recipes added by bartender accounts are collected here.'
					}
					action={
						currentUser.bartender ? (
							<ButtonLink to="/cocktails" variant="outline">
								Go to cocktails
							</ButtonLink>
						) : undefined
					}
				/>
			) : (
				<ul className={cn(gridClass, 'list-none m-0 p-0')}>
					{cocktailsCreated.map((cocktail) => (
						<CreationRow
							key={cocktail.id}
							cocktailId={cocktail.id}
							onDelete={() => setConfirm({ kind: 'delete', id: cocktail.id })}
						/>
					))}
				</ul>
			),
	}

	const likedTab = {
		id: 'liked',
		label: 'Liked',
		count: likedSnapshot.length,
		content:
			likedSnapshot.length === 0 ? (
				<EmptyState
					icon={<Heart />}
					title="Nothing liked yet"
					description="Tap the heart on any drink and it lands here, so you can find it again next time you’re at the bar."
					action={
						<ButtonLink to="/cocktails" variant="outline">
							Browse cocktails
						</ButtonLink>
					}
				/>
			) : (
				<div className="flex flex-col gap-6">
					<p className="m-0 text-[0.9375rem] text-muted-foreground">
						Unliking keeps a drink here until you leave the page, in case you change your mind.
					</p>
					<ul className={cn(gridClass, 'list-none m-0 p-0')}>
						{likedSnapshot.map((like) => (
							<li key={like.id}>
								<CocktailCard id={like.liked_cocktail_id} />
							</li>
						))}
					</ul>
				</div>
			),
	}

	const followingTab = {
		id: 'following',
		label: 'Following',
		count: visibleFollowedUsers.length,
		content:
			visibleFollowedUsers.length === 0 ? (
				<EmptyState
					icon={<UserRound />}
					title="You’re not following anyone yet"
					description="Follow bartenders from any drink they’ve made and you’ll see who you trust in one place."
					action={
						<ButtonLink to="/cocktails" variant="outline">
							Find bartenders
						</ButtonLink>
					}
				/>
			) : (
				<PeopleList>
					{visibleFollowedUsers.map((followed) => (
						<PersonRow
							key={followed.id}
							person={followed.followee}
							action={(creator) => (
								<FollowButton
									following
									name={creator.name}
									onToggle={() => handleUnfollow(followed.id)}
									pending={pendingFollowId === followed.id}
								/>
							)}
						/>
					))}
				</PeopleList>
			),
	}

	const followersTab = {
		id: 'followers',
		label: 'Followers',
		count: visibleFollowers.length,
		content:
			visibleFollowers.length === 0 ? (
				<EmptyState
					icon={<Users />}
					title="No followers yet"
					description="When someone follows you, they’ll show up here."
				/>
			) : (
				<PeopleList>
					{visibleFollowers.map((follower) => (
						<PersonRow
							key={follower.id}
							person={follower.follower}
							action={(creator) => (
								<Button
									variant="outline"
									size="sm"
									onClick={() => setConfirm({ kind: 'remove', id: follower.id, name: creator.name })}
									aria-label={`Remove ${creator.name} from your followers`}
								>
									Remove
								</Button>
							)}
						/>
					))}
				</PeopleList>
			),
	}

	// v0's own conditional tab order (profile-view.tsx), per the approved
	// decision: bartenders see their creations first, everyone else sees
	// what they've liked first. currentUser (and therefore .bartender) is
	// already resolved by the time this component ever renders — no
	// loading phase to race against, so the initial order Tabs.jsx reads
	// via its own items[0] default is correct on the very first render.
	const tabs = currentUser.bartender
		? [creationsTab, likedTab, followingTab, followersTab]
		: [likedTab, creationsTab, followingTab, followersTab]

	const confirmCopy =
		confirm?.kind === 'delete'
			? {
					title: `Delete ${confirmCocktail?.name}?`,
					description: `This removes the recipe and its ${confirmCocktail?.likes_count ?? 0} likes. This can’t be undone.`,
					keep: 'Keep it',
					action: 'Delete cocktail',
					busy: 'Deleting',
				}
			: confirm?.kind === 'remove'
				? {
						title: `Remove ${confirm.name}?`,
						description: `${confirm.name.split(' ')[0]} won’t be notified, and can follow you again later.`,
						keep: 'Cancel',
						action: 'Remove follower',
						busy: 'Removing',
					}
				: { title: '', description: '', keep: '', action: '', busy: '' }

	return currentUser ? (
		<div className="mx-auto max-w-wide px-5 pb-8 pt-8 text-left md:px-8 lg:px-12 lg:pt-12">
			<ProfileInfo currentUser={currentUser} />

			<Tabs items={tabs} label="Your profile" className="mt-6 lg:mt-8" />

			<p role="status" aria-live="polite" className="sr-only">
				{notice}
			</p>

			<Overlay
				open={confirm !== null && !confirmTargetHidden}
				onClose={() => !confirming && setConfirm(null)}
				title={confirmCopy.title}
				description={confirmCopy.description}
			>
				<div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
					{/* data-autofocus, not autoFocus: see Overlay.jsx's own comment —
					    React's autoFocus silently fails here since the dialog isn't
					    open yet when it fires; this is Overlay's real, working
					    mechanism for defaulting focus to the safe action instead of
					    the destructive one, confirmed live. */}
					<Button
						variant="outline"
						onClick={() => setConfirm(null)}
						disabled={confirming}
						data-autofocus=""
					>
						{confirmCopy.keep}
					</Button>
					<Button variant="accent" onClick={runConfirm} loading={confirming} loadingLabel={confirmCopy.busy}>
						{confirmCopy.action}
					</Button>
				</div>
			</Overlay>
		</div>
	) : (
		<Error>No user found</Error>
	)
}

export default React.memo(Profile)
