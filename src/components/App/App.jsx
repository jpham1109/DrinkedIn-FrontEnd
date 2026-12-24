import { Navigate, Route, Routes } from 'react-router-dom'
import Styles from './App.module.css'
import React, { Suspense, useEffect } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import NavBar from '../NavBar/NavBar'
import { AuthGateProvider } from '../design-system/AuthGate'
import { Button } from '../design-system/Button'
import { Footer } from '../design-system/Footer'
import { ErrorState } from '../design-system/States'
import { RouteErrorBoundary } from './RouteErrorBoundary'
import { hydrateAccount } from '../../features/api/apiSlice'
import { useGetUserQuery } from '../../features/auth/authSlice'
import { refreshCsrfToken } from '../../features/csrf/csrfSlice'
import { selectAccountStatus } from '../../features/session/sessionSlice'
import { useSessionSync } from '../../features/session/sessionSync'

const Home = React.lazy(() => import('../Home/Home'))
const Signup = React.lazy(() => import('../../features/auth/Signup/Signup'))
const Login = React.lazy(() => import('../../features/auth/Login/Login'))
const Profile = React.lazy(() => import('../../features/auth/Profile/Profile'))
const CocktailsContainer = React.lazy(() =>
	import('../../features/cocktails/CocktailsContainer/CocktailsContainer')
)
const CocktailDetail = React.lazy(() =>
	import('../../features/cocktails/CocktailDetail/CocktailDetail')
)
const CocktailEdit = React.lazy(() =>
	import('../../features/cocktails/CocktailEdit/CocktailEdit')
)
const CategoriesContainer = React.lazy(() =>
	import('../../features/categories/CategoriesContainer/CategoriesContainer')
)
const CategoryDetail = React.lazy(() =>
	import('../../features/categories/CategoryDetail/CategoryDetail')
)
const ProtectedRoute = React.lazy(() => import('../../routing/ProtectedRoute'))

function App() {
	const dispatch = useDispatch()

	// The CSRF token store is deliberately in-memory only, never persisted
	// (see csrfSlice.js) — a hard page refresh wipes it even though a
	// valid Rails session cookie (HttpOnly, survives reload) may still
	// exist. Without this, the first CSRF-protected mutation after a
	// refresh would fail with csrf_invalid despite the user still being
	// logged in (an anonymous visitor's first mutation needs a token too,
	// same fetch covers both cases). Non-fatal if it fails: login and
	// signup refresh again before submitting.
	useEffect(() => {
		refreshCsrfToken(dispatch).catch((error) => {
			console.error('Failed to fetch a CSRF token on startup:', error)
		})
	}, [dispatch])

	// Cross-tab session notifications (features/session/sessionSync.js).
	useSessionSync()

	// App-bootstrap account check (PR 3, FE-1, FE-1.1). The account is
	// memory-only, so after a reload it is empty until this settles; only a
	// live Rails session can restore it. Its result is applied by the
	// session base query (apiSlice.js), the single writer of the account:
	// success stores the account, a 401 marks an anonymous visitor, anything
	// else leaves the account unconfirmed (the notice below). ProtectedRoute,
	// NavBar and AuthGate derive checking/loggedIn/loggedOut/unavailable from
	// the session's account status (selectAuthPresence); their own hooks on
	// this cache entry fire no second request.
	useGetUserQuery()

	// /me failed for a reason other than "not logged in" (server error,
	// network). Whether there is a session is unknown — a tab reconciling
	// after another tab's change has already cleared its account, so this
	// can't depend on one being stored. Nothing editorial is enabled
	// meanwhile (§3.2 item 5); say so and offer a retry rather than looking
	// silently logged out. Distinct from a confirmed logout (/me 401).
	const accountStatus = useSelector(selectAccountStatus)
	const showAccountUnconfirmed = accountStatus === 'unconfirmed'

	return (
		<AuthGateProvider>
			<div className={Styles.App}>
				<NavBar />
				{showAccountUnconfirmed && (
					<div className="mx-auto max-w-wide px-5 pt-4 md:px-8 lg:px-12">
						<ErrorState
							title="We couldn’t load your account details"
							description="Some account features are unavailable until they load."
							action={
								<Button variant="outline" size="sm" onClick={() => dispatch(hydrateAccount())}>
									Try again
								</Button>
							}
						/>
					</div>
				)}
				{/* id="main" is the new Navbar's skip-link target (PR4); tabIndex
				    makes a non-interactive landmark focusable so the skip link
				    actually moves keyboard focus, not just scroll position. */}
				<main id="main" tabIndex={-1}>
					<RouteErrorBoundary>
						<Suspense fallback={<div>Loading...</div>}>
							<Routes>
								<Route path="/" element={<Home />} />
								<Route path="/signup" element={<Signup />} />
								<Route path="/login" element={<Login />} />
								<Route element={<ProtectedRoute />}>
									<Route path="/profile" element={<Profile />} />
									<Route path="/cocktails/:id/edit" element={<CocktailEdit />} />
								</Route>
								<Route path="/categories" element={<CategoriesContainer />} />
								<Route path="/categories/:id" element={<CategoryDetail />} />
								<Route path="/cocktails" element={<CocktailsContainer />} />
								<Route path="/cocktails/:id" element={<CocktailDetail />} />
								<Route path="*" element={<Navigate to="/" replace />} />
							</Routes>
						</Suspense>
					</RouteErrorBoundary>
				</main>
				{/* Sibling to <main>, not nested inside it — same landmark
				    structure v0's own SiteFooter uses (outside <main>). Rendered
				    once here, globally, for every route (ai/v1-redesign-plan.md
				    PR9's footer-scope decision) — not embedded in Home.jsx, so
				    there's exactly one Footer in the DOM regardless of route. */}
				<Footer />
			</div>
		</AuthGateProvider>
	)
}

export default App
