# KKI Global Dialogue — Technical Guide

> This guide is for developers and maintainers. For the community-facing
> overview of the project, its mission, and KKI's programs, see the
> [main README](../README.md).

A full-stack **Next.js 16 (App Router)** application. This is the previous
`kki-smart-connects-frontend` (Next.js) and `kki-smart-connects-backend`
(Express + Socket.IO) merged into a **single Next.js app**: the pages/components
are kept as-is and the Express API is re-implemented as Next.js Route Handlers,
with real-time messaging served by a custom Next.js server.

## Stack

- Next.js 16 (App Router, Turbopack)
- Firebase Authentication (client SDK + Firebase Admin)
- MongoDB (official driver)
- Cloudinary (profile photo uploads)
- Azure Translator (message translation)
- Socket.IO (real-time messaging) — hosted alongside Next.js
- Tailwind CSS v4 + daisyUI + shadcn UI

## Getting started

```bash
npm install
npm run dev      # custom server (Next.js + Socket.IO) on http://localhost:3000
```

Other scripts:

```bash
npm run build    # production build (next build)
npm run start    # production custom server (node server.mjs --production)
npm run lint     # eslint
```

> `npm run dev` / `npm run start` use `server.mjs`, a custom server that runs
> Next.js and Socket.IO in the same process. A plain `next dev` alone will not
> serve the real-time socket.

## API (former Express routes → Route Handlers)

All endpoints keep their original paths, auth (`Authorization: Bearer <Firebase ID token>`)
and response shapes.

| Method | Path                          | Handler file |
| ------ | ----------------------------- | ------------ |
| GET    | `/api/health`                 | `src/app/api/health/route.js` |
| GET    | `/api/users/me`               | `src/app/api/users/me/route.js` |
| PUT    | `/api/users/me`               | `src/app/api/users/me/route.js` |
| PATCH  | `/api/users/update/language`  | `src/app/api/users/update/language/route.js` |
| POST   | `/api/uploads/profile`        | `src/app/api/uploads/profile/route.js` |
| GET    | `/api/messages/users`         | `src/app/api/messages/users/route.js` |
| GET    | `/api/messages/conversations` | `src/app/api/messages/conversations/route.js` |
| GET    | `/api/messages/[id]`          | `src/app/api/messages/[id]/route.js` |
| POST   | `/api/messages/send/[id]`     | `src/app/api/messages/send/[id]/route.js` |
| GET    | `/api/translate/get`          | `src/app/api/translate/get/route.js` |

### Server helpers (`src/lib/server`)

- `db.js` — MongoDB connection (shared via a Node global)
- `firebase-admin.js` — lazily initialised Firebase Admin Auth
- `auth.js` — `verifyFirebaseToken` (the former Express middleware)
- `cloudinary.js` — Cloudinary client
- `translate.js` — Azure Translator translation service
- `socket.js` — access to the shared Socket.IO instance
- `http.js` — `ApiError` + JSON/error response helpers

## Real-time messaging

`server.mjs` creates one HTTP server that serves both Next.js and Socket.IO.
Route Handlers publish `newMessage`, `messageTranslated` and
`messageTranslationFailed` through the shared Socket.IO instance
(`src/lib/server/socket.js`). The client connects with the same
`socket.io-client` hook (`src/hooks/useChatSocket.jsx`) to the current origin.

## Environment

Configuration lives in `.env` (see the file for the full list). Notable keys:

- `MONGODB_URI`, `DB_NAME` — MongoDB
- `GOOGLE_APPLICATION_CREDENTIALS=./serviceAccountKey.json` — Firebase Admin
- `CLOUDINARY_*` — image uploads
- `AZURE_TRANSLATOR_KEY_1` — translation (primary provider); `AZURE_TRANSLATOR_KEY_2` is used
  automatically when KEY_1 is empty, and `AZURE_TRANSLATOR_REGION` (+ optional
  `AZURE_TRANSLATOR_ENDPOINT`) configure a regional or sovereign-cloud resource
- `TRANSLATE_FREE_FALLBACK` — **free, key-less translation fallback** (default on):
  when Azure fails with a missing key, HTTP error, rate limit/quota, timeout or an
  unusable answer, `translateText` retries through `@vitalets/google-translate-api` and
  returns its text. If that also fails, the ORIGINAL provider error is rethrown, so queue
  retries and `provider_*` diagnostics are unchanged. Set `0` to disable.
- `NEXT_PUBLIC_FB_*` — Firebase client config
- `NEXT_PUBLIC_SERVER_URL=/api` (same-origin API), `NEXT_PUBLIC_SOCKET_URL=` (same-origin socket)

### Build-time configuration (CI)

`next build` prerenders pages, and the root layout imports the Firebase client config, so the
`NEXT_PUBLIC_*` values are INLINED into the bundle at build time. `src/config/config.firebase.js`
therefore initializes the SDK only when a usable configuration is present:

- a build with NO variables still succeeds: the missing key NAMES are reported in the browser
  console and in the sign-in error message, while the rest of the app renders, so CI can
  never be blocked by a missing secret (this is what run #20261113.1 used to fail on:
  `auth/invalid-api-key`);

- a DEPLOYABLE build needs the public browser values: `NEXT_PUBLIC_FB_*`,
  `NEXT_PUBLIC_SERVER_URL`, `NEXT_PUBLIC_SOCKET_URL`, `NEXT_PUBLIC_REALTIME_TRANSPORT`,
  `NEXT_PUBLIC_REALTIME_PATH`. They ship inside the JS bundle by design, so they are NOT
  secrets;
- server-only secrets (`MONGODB_URI`, `FIREBASE_SERVICE_ACCOUNT_JSON`,
  `AZURE_TRANSLATOR_KEY_*`, `CLOUDINARY_*`) belong in the App Service application settings
  (runtime), never in the bundle.

`azure-pipelines.yml` is the Azure DevOps definition (`npm ci` + `npm run build` on Node
26.x). Define the public values as pipeline variables or in a Library variable group; the
build step forwards them explicitly, and an unfilled variable is reported instead of being
silently inlined.

## Frontend structure

- `src/app` — routes: `/`, `/login`, `/register`, `/chat`, `/m/profile`
- `src/components` — UI (header/footer, chat, ui primitives, hero, popups)
- `src/context`, `src/hooks`, `src/utils`, `src/config`, `src/lib` — auth + chat logic
