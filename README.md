# Kinpour — Web Client

> Every order is a good order.

Kinpour is a cocktail discovery app and personal recipe library built around
an editorially curated catalog. Visitors browse cocktails and cocktail
families; members save the drinks they like and follow the bartenders and
creators behind them.

Kinpour is in active development ahead of its first public launch. It is not
publicly launched yet.

This repository holds the React single-page application. The Rails API lives
in the companion repository,
[DrinkedIn-BackEnd](https://github.com/jpham1109/DrinkedIn-BackEnd). The
repository and package names still carry the project's earlier name,
DrinkedIn.

## Features

**Implemented**

- Browse the published catalog by cocktail family (category) or as a single
  list, with search and sorting.
- Cocktail detail pages with ingredients, method, category and creator
  attribution.
- Sign up, log in and log out with Rails cookie-based session authentication.
- Like cocktails and follow bartenders. Visitors who aren't logged in are
  prompted to log in or sign up instead.
- A profile page with the member's creations, liked cocktails, the people
  they follow and their followers, plus profile editing.
- Unpublished (draft) cocktails stay hidden unless the server has confirmed
  the account is an editor.

**Planned / in progress**

- Editorial tools in the web client for managing the catalog, such as
  publishing and unpublishing. The API already restricts catalog changes to
  editors; the matching web controls are still being built.

## Tech stack

| Area | Technology |
| --- | --- |
| UI | React 17 |
| State and data fetching | Redux Toolkit 1.9 and RTK Query, React Redux 7 |
| Routing | React Router 6 |
| Styling | Tailwind CSS v4, plus design tokens in [`src/styles/design-tokens.css`](src/styles/design-tokens.css) |
| Build | Create React App 5 (`react-scripts`), extended with CRACO 7 |
| Forms | React Hook Form |
| Tests | Jest and React Testing Library (through `craco test`) |

CRACO exists for one reason: it lets CRA's webpack build load the real
[`postcss.config.js`](postcss.config.js), so Tailwind's PostCSS plugin runs
before anything else, without ejecting. See
[`craco.config.js`](craco.config.js).

## Architecture

```
src/
├── index.js               Entry point: Redux Provider, router, initial catalog fetch
├── app/                   Store setup and one-time cleanup of legacy browser storage
├── components/
│   ├── App/               Routes, startup account check, route error boundary
│   ├── design-system/     Shared UI: Button, Navbar, Footer, Overlay, AuthGate, …
│   ├── Home/              Landing page sections
│   └── NavBar/            Connects the design-system Navbar to the session
├── features/
│   ├── api/               RTK Query API definition and session-aware base query
│   ├── auth/              Login, Signup, Profile, account queries and mutations
│   ├── categories/        Category list and detail
│   ├── cocktails/         Catalog, detail, edit, create, like and follow hooks
│   ├── csrf/              In-memory CSRF token
│   ├── follows/, likes/   Social mutations
│   └── session/           Session state, cross-tab sync, auth presence selectors
├── routing/               ProtectedRoute for logged-in pages
├── styles/                Tailwind v4 theme and design tokens
└── util/                  Small helpers
```

**How the client talks to the API**

- Every request goes through one RTK Query API slice,
  [`src/features/api/apiSlice.js`](src/features/api/apiSlice.js), to
  `REACT_APP_BACKEND_URL`.
- Requests are sent with `credentials: 'include'`, so the browser carries the
  Rails session cookie.
- The client fetches a CSRF token from `GET /csrf_token`, keeps it in memory
  only, and sends it as `X-CSRF-Token` on every request. It fetches a new one
  after login, signup and logout.
- The account lives in memory only. After a page load, `GET /me` is the only
  thing that restores it. No account data is written to `localStorage`.
- Login, signup and logout advance a session "epoch" and reset the API cache,
  so responses that belong to an earlier session are discarded.
- Other open tabs hear about a session change through a `localStorage` key
  that carries only a random transition id, never account data. They then
  re-check `GET /me`.
- Editorial visibility, such as seeing drafts, requires an account the server
  has confirmed as an editor. A stored or provisional account is never
  enough.

## Prerequisites

- **Node.js 22.23.5**, pinned in [`.nvmrc`](.nvmrc). `package.json` requires
  Node 20 or later.
- **npm**, which comes with Node. The project uses `package-lock.json`; don't
  use Yarn.
- **The Kinpour API running locally.** See the
  [backend README](https://github.com/jpham1109/DrinkedIn-BackEnd#readme).
  By default it serves on `http://localhost:3010`.

## Local setup

```sh
git clone https://github.com/jpham1109/DrinkedIn-FrontEnd.git
cd DrinkedIn-FrontEnd

nvm install        # first time only: installs the version in .nvmrc
nvm use            # every new shell
npm ci             # installs exactly what package-lock.json specifies

cp .env.example .env
npm start
```

Then open <http://localhost:3030>.

### Environment variables

[`.env.example`](.env.example) lists them:

| Variable | Local value | Purpose |
| --- | --- | --- |
| `REACT_APP_BACKEND_URL` | `http://localhost:3010` | Base URL of the Rails API, with no trailing slash |
| `PORT` | `3030` | Dev-server port. The production build doesn't use it |

CRA compiles `REACT_APP_*` values into the JavaScript bundle at build time.
Changing one means restarting `npm start`, or rebuilding for production.

The API only accepts cross-origin requests from the origin in its
`CLIENT_URL` setting, which defaults to `http://localhost:3030`. If you change
`PORT`, change `CLIENT_URL` in the backend's `.env` to match.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Starts the development server on `PORT` (3030) |
| `npm test` | Runs Jest in interactive watch mode |
| `CI=true npm test` | Runs the whole suite once, without watching |
| `npm run build` | Writes an optimised production build to `build/` |

The tests don't call the real API; they mock `fetch`. The suite includes
tests that render the real app store and `<App />`, for example for startup,
session changes and cross-tab sync.

`package.json` still has CRA's `eject` script. This project doesn't need it,
and ejecting would remove the CRACO setup.

## Deployment (Render)

The production web client is a Render **Static Site**, defined in
[`render.yaml`](render.yaml):

- **Build command:** `npm ci && npm run build`. **Publish directory:**
  `build/`.
- **`NODE_VERSION`** is set in `render.yaml` and governs Render's build. Keep
  it in sync with `.nvmrc`.
- **`REACT_APP_BACKEND_URL`** must be set to the deployed API's URL *before*
  the build runs, because the value is compiled into the bundle. Deploy the
  API first. Changing this value requires a rebuild, not just a restart.
- **SPA routing:** every path is rewritten to `/index.html` with a 200, so a
  hard refresh or a direct link to a route such as `/cocktails/42` works.
  [`public/_redirects`](public/_redirects) and the `routes` block in
  `render.yaml` both configure this, and are kept in sync deliberately.

The API's production configuration currently issues its session cookie with
`SameSite=None; Secure`, so the cookie is sent on cross-site requests from
the web client. The API's `CLIENT_URL` must be exactly this static site's
origin.

## Troubleshooting

**"Cannot find native binding" or Tailwind errors on start or build.**
Tailwind v4's engine, `@tailwindcss/oxide`, ships native bindings only for
Node 20 and later. Under an older Node, `npm ci` quietly skips the binding and
the failure appears later. Run `nvm use` first, then reinstall:

```sh
nvm use
rm -rf node_modules
npm ci
```

Also check that an older `node` from Homebrew or the system isn't ahead of
nvm on your `PATH`: `node -v` should print `v22.23.5`.

**Apple Silicon.** Make sure Node is the native arm64 build, not an x86_64
build running under Rosetta:

```sh
node -p "process.arch"   # should print arm64
file "$(which node)"     # should mention arm64
```

If it doesn't, reinstall Node with `nvm install` from a native (arm64)
terminal.

**Logged out after every request, or CORS errors in the console.** Check that
`REACT_APP_BACKEND_URL` points at the running API, that the API's
`CLIENT_URL` exactly matches the origin you're browsing, and that you
restarted `npm start` after editing `.env`.

## Related repositories

- **API:** [DrinkedIn-BackEnd](https://github.com/jpham1109/DrinkedIn-BackEnd).
  Rails 7, PostgreSQL, GoodJob, Active Storage.
