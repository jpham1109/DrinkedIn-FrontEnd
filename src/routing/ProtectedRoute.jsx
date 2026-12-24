import { useSelector } from 'react-redux'
import { Navigate, Outlet } from 'react-router-dom'
import { useGetUserQuery } from '../features/auth/authSlice'
import { selectAuthPresence } from '../features/session/sessionSlice'

const ProtectedRoute = () => {
	// Shares App.jsx's /me cache entry (same endpoint, no args: no extra
	// request); kept so the guard holds its own subscription.
	useGetUserQuery()

	// Decided from the session's account status (FE-1.1, D1), never from
	// whether an account object happens to be stored: the account is
	// memory-only, so after a reload it is empty until /me settles.
	const presence = useSelector(selectAuthPresence)

	if (presence === 'checking') {
		return <div>Checking login status...</div>
	}

	// Only a backend-confirmed absence of a session redirects.
	if (presence === 'loggedOut') {
		return <Navigate to="/login" />
	}

	// /me failed and no account is stored: unknown, not logged out. App
	// already shows the account-unavailable notice with its retry above
	// <main>; render nothing here rather than a second message or an
	// endless "checking". A retry that succeeds renders the route; one
	// that finds no session (401) redirects.
	if (presence === 'unavailable') {
		return null
	}

	return <Outlet />
}

export default ProtectedRoute
