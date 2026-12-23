import { useCallback, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useDispatch } from 'react-redux'
import { Link, useNavigate } from 'react-router-dom'
import { Button } from '../../../components/design-system/Button'
import { Input } from '../../../components/design-system/Field'
import { ErrorState } from '../../../components/design-system/States'
import { registerOptions } from '../../../data/formOptions'
import { debounce } from '../../../util/debounce'
import { beginSession, hydrateAccount } from '../../api/apiSlice'
import { useSignupUserMutation } from '../authSlice'
import { refreshCsrfToken, setCsrfToken } from '../../csrf/csrfSlice'
import { useSessionGuard } from '../../session/sessionSlice'
import { extractApiErrors } from '../../../util/extractApiError'

// Ported from Design/drinked-in-ui-redesign/components/auth/auth-form.tsx (mode:
// 'signup'), restyled only — same container unchanged from before the
// redesign: same useSignupUserMutation, same pre-submit + post-success
// refreshCsrfToken calls, same extractApiErrors envelope parsing
// (ai/v1-redesign-plan.md PR5 — these are verified-working behaviors, not
// implementation details v0's prototype gets to replace).
//
// Two adaptations beyond v0's prototype, which only modeled username +
// password:
// - full_name / bartender fields: real, backend-meaningful data v0's demo
//   form never needed. Kept using the existing field names/shape.
// - password_confirmation: v0's own comment claims has_secure_password
//   "auto-validates [it] for free if the param is present" — checked
//   against the actual Rails code (ai/v1-redesign-plan.md's claim doesn't
//   hold): UsersController#user_params only permits :full_name, :username,
//   :password, :location, :bartender, :avatar — password_confirmation
//   isn't in that list, so strong parameters silently drops it before it
//   ever reaches the model; confirmed empirically (a mismatched
//   confirmation submitted via curl still returned 201). Validated
//   client-side only below — a real typo safeguard, just not a
//   server-enforced one. Not fixing the backend permit list here: out of
//   scope for a frontend redesign PR, and no security exposure (the
//   confirmation step is a UX safeguard against the user's own typos, not
//   an authorization boundary).
//
// v0's AuthForm renders its own `<main id="main">` — dropped here, since
// App.jsx already wraps every route in exactly one `<main id="main">` for
// the Navbar's skip link (PR4); a second one would duplicate the id and
// break the skip link's anchor jump.
function Signup() {
	const [signupUser, { isLoading }] = useSignupUserMutation()
	const {
		register,
		handleSubmit,
		watch,
		clearErrors,
		formState: { errors, isSubmitting },
	} = useForm()

	const [signupError, setSignupError] = useState(null)
	const [showPassword, setShowPassword] = useState(false)

	// isLoading alone only reflects the signupUser mutation itself — it
	// goes false the moment POST /signup settles, which is *before* the
	// post-success CSRF refresh (and its possible retry) in handleSignup
	// below have finished. Gating the submit button on isLoading alone
	// left a real window where it re-enabled and a second signup request
	// could be triggered while that recovery was still pending.
	// formState.isSubmitting stays true for react-hook-form's entire
	// async onSubmit handler — including everything awaited inside it —
	// so combining both covers the whole signup process, not just the
	// mutation's own in-flight window.
	const isSigningUp = isLoading || isSubmitting

	const dispatch = useDispatch()
	const navigate = useNavigate()

	// register() returns a new handler closure each call — captured once
	// per render so each onChange wrapper below can call the real
	// react-hook-form handler and still add the debounced-error-clear
	// side effect, instead of two independent registrations fighting
	// over which onChange wins.
	const fullNameField = register('full_name')
	const usernameField = register('username', registerOptions.username)
	const emailField = register('email', registerOptions.email)
	const passwordField = register('password', registerOptions.password)
	const passwordConfirmationField = register('password_confirmation', {
		required: 'Please confirm your password',
		validate: (value) => value === watch('password') || 'Passwords don’t match',
	})

	// No mount-time CSRF fetch here — App.jsx fetches one once for the
	// whole app on initial load/hard refresh, which already covers
	// landing directly on this route. The pre-submit refresh below is
	// still needed on top of that: App.jsx's fetch only runs once per
	// mount, so it can't account for the session being rotated by
	// anything that happens after (e.g. a logout in another tab sharing
	// the same cookie jar, or NavBar's own logout-triggered refresh
	// landing out of order relative to it) — this guarantees the token
	// used for THIS submission actually matches the session's current
	// secret, regardless of how stale the one already in memory might be.

	const beginGuard = useSessionGuard()
	// Guards against overlapping submissions across the whole flow,
	// including the CSRF refresh before the request and the recovery and
	// hydration after it (a second POST would report "username taken" to a
	// user who just registered).
	const submittingRef = useRef(false)

	const handleSignup = async (data, e) => {
		e.preventDefault()
		if (submittingRef.current) return
		submittingRef.current = true
		try {
			await runSignup(data)
		} finally {
			submittingRef.current = false
		}
	}

	const runSignup = async (data) => {
		// Registration. Only a failure in THIS try is a signup failure (the
		// catch below); everything after a successful response is handled
		// separately so a registered user is never told their account
		// wasn't created.
		let response
		try {
			await refreshCsrfToken(dispatch)
			response = await signupUser(data).unwrap()
		} catch (requestError) {
			console.error('Failed to sign up:', requestError)
			const apiErrors = extractApiErrors(requestError)
			const usernameMessage = apiErrors?.find((err) => err.field === 'username')?.message
			const emailMessage = apiErrors?.find((err) => err.field === 'email')?.message
			// Same fix as extractErrorMessage (util/extractApiError.js): don't
			// fall back to requestError.error — that's RTK Query's raw
			// transport-level string (e.g. a literal "TypeError: Failed to
			// fetch" on a forced pre-submit CSRF-refresh failure, confirmed
			// live), not user-facing copy.
			const genericMessage = apiErrors
				? apiErrors
						.filter((err) => err.field !== 'username' && err.field !== 'email')
						.map((err) => err.message)
						.join(' ') || null
				: 'Something went wrong. Please try again.'
			setSignupError({
				username: usernameMessage ?? null,
				email: emailMessage ?? null,
				generic: genericMessage,
			})
			return
		}

		// Signup calls reset_session server-side too, rotating the
		// session's CSRF secret — refresh. Signup has *already* succeeded
		// by this point, so a failure in this best-effort refresh must
		// never be treated as a signup failure — that would incorrectly
		// tell a successfully-registered user their account wasn't
		// created. One immediate retry covers the realistic transient case
		// (a one-off blip on a GET right after a successful POST); if that
		// also fails, explicitly clear the now-stale pre-signup token
		// rather than leave a confidently-wrong value in memory — the next
		// protected request will simply go out without one and get the
		// same csrf_invalid handling any other CSRF failure already gets.
		//
		// Runs BEFORE the session reset below, for the same reason as
		// login: see beginSession (apiSlice.js).
		const isCurrent = beginGuard()
		try {
			await refreshCsrfToken(dispatch)
		} catch (firstRefreshError) {
			console.error('Post-signup CSRF refresh failed, retrying once:', firstRefreshError)
			try {
				await refreshCsrfToken(dispatch)
			} catch (secondRefreshError) {
				console.error('Post-signup CSRF refresh retry also failed:', secondRefreshError)
				// Only if no later transition has fetched a valid token since.
				if (isCurrent()) dispatch(setCsrfToken(null))
			}
		}

		// Registered and logged in. Start the new session: the signup
		// response is a provisional account, the API cache is reset, and
		// other tabs are told to reconcile.
		dispatch(beginSession({ user: response.user, broadcast: true }))

		// The authoritative account: a fresh GET /me replaces the
		// provisional one (decisions.md #38 item 10). A failure here is not
		// a registration failure either: the account exists and the user
		// is logged in. 'unconfirmed' shows App's retry notice; nothing
		// editorial is enabled meanwhile (public signup can't grant editor
		// anyway).
		await dispatch(hydrateAccount())

		// Either way, signup itself always completes and always navigates.
		navigate('/cocktails')
	}

	// clear signup error only if there is an error
	const clearSignupError = useCallback(() => {
		if (signupError) {
			setSignupError(null)
		}
	}, [signupError])
	// debounce clear signup error so that the error message does not flash on the screen
	const debouncedClearSignupError = debounce(clearSignupError, 500)

	return (
		// text-left: the app's legacy `.App` wrapper (App.module.css) sets
		// `text-align: center`, which — being an inherited property —
		// cascades down into every route, including this one, unless
		// overridden; v0's own auth-form.tsx has no centered text anywhere
		// in this screen (confirmed by reading it, not assumed), so this
		// restores v0's actual left-aligned intent rather than introducing
		// a new one. Same fix already applied to CocktailCard.jsx and
		// CocktailsContainer.jsx for the same inherited rule.
		<div className="mx-auto flex w-full max-w-md flex-col gap-8 px-5 pb-8 pt-12 md:pt-20 text-left">
			<header className="flex flex-col gap-3">
				<h1 className="type-h1 text-balance">Pull up a stool.</h1>
				<p className="text-pretty leading-relaxed text-muted-foreground">
					A free account lets you like drinks and follow the bartenders who make them.
				</p>
			</header>

			{signupError?.generic && (
				<ErrorState title="Couldn’t create your account" description={signupError.generic} />
			)}

			<form onSubmit={handleSubmit(handleSignup)} noValidate className="flex flex-col gap-5">
				<Input
					id="signup-full-name"
					label="Full name"
					autoComplete="name"
					autoFocus
					disabled={isLoading}
					{...fullNameField}
					onChange={(e) => {
						fullNameField.onChange(e)
						debouncedClearSignupError()
					}}
				/>
				<Input
					id="signup-username"
					label="Username"
					autoComplete="username"
					autoCapitalize="none"
					spellCheck={false}
					disabled={isLoading}
					error={errors.username?.message ?? signupError?.username}
					{...usernameField}
					onChange={(e) => {
						usernameField.onChange(e)
						clearErrors('username')
						debouncedClearSignupError()
					}}
				/>
				<Input
					id="signup-email"
					type="email"
					label="Email"
					autoComplete="email"
					disabled={isLoading}
					error={errors.email?.message ?? signupError?.email}
					{...emailField}
					onChange={(e) => {
						emailField.onChange(e)
						clearErrors('email')
						debouncedClearSignupError()
					}}
				/>
				<Input
					id="signup-password"
					type={showPassword ? 'text' : 'password'}
					label="Password"
					autoComplete="new-password"
					disabled={isLoading}
					error={errors.password?.message}
					{...passwordField}
					onChange={(e) => {
						passwordField.onChange(e)
						clearErrors('password')
						debouncedClearSignupError()
					}}
				/>
				<Input
					id="signup-password-confirmation"
					type={showPassword ? 'text' : 'password'}
					label="Confirm password"
					autoComplete="new-password"
					disabled={isLoading}
					error={errors.password_confirmation?.message}
					{...passwordConfirmationField}
					onChange={(e) => {
						passwordConfirmationField.onChange(e)
						clearErrors('password_confirmation')
						debouncedClearSignupError()
					}}
				/>

				<div className="flex flex-col gap-3">
					<label className="flex w-fit cursor-pointer items-center gap-2.5 text-sm text-muted-foreground">
						<input
							type="checkbox"
							checked={showPassword}
							onChange={(e) => setShowPassword(e.target.checked)}
							className="size-4 accent-primary"
						/>
						Show password
					</label>
					<label className="flex w-fit cursor-pointer items-center gap-2.5 text-sm text-muted-foreground">
						<input type="checkbox" className="size-4 accent-primary" {...register('bartender')} />
						I’m a bartender
					</label>
				</div>

				<Button type="submit" size="lg" loading={isSigningUp} loadingLabel="Creating account" className="mt-1 w-full">
					Create account
				</Button>
			</form>

			<p className="border-t border-border pt-6 text-[0.9375rem] text-muted-foreground">
				Already have an account?{' '}
				<Link
					to="/login"
					className="font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
				>
					Log in
				</Link>
			</p>
		</div>
	)
}

export default Signup
