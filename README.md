# Poly Tracker

[![CI](https://github.com/GibbHubb/Poly_Tracker-/actions/workflows/ci.yml/badge.svg)](https://github.com/GibbHubb/Poly_Tracker-/actions/workflows/ci.yml)

Mobile-first, offline-capable GIS web app for tracking poly pipe runs, water troughs, turkey nests, bores and paddock
boundaries on cattle farms. Draw on a satellite map in the paddock with no signal; export high-resolution PDF maps.

**Live:** https://poly-tracker-ashy.vercel.app (Vercel, with the API as one serverless function, on Supabase PostGIS)

![A demo farm: paddocks, poly runs and water points on Esri satellite imagery](docs/media/map.png)

*Screenshot of a made-up demo farm.*

**Stack:** React 18 · Vite · TypeScript · MapLibre GL · Workbox PWA · Dexie (IndexedDB) · Node 20 + Express · Zod ·
PostgreSQL 16 + PostGIS · Supabase · Vercel

**Tests:** 530 in CI: 286 web (Vitest) + 244 API.

## What's interesting here

- **Works offline, syncs later.** Edits made with no signal queue in IndexedDB and replay oldest-first on reconnect;
  map tiles and API reads are cached by the service worker ([`web/src/lib/sync.ts`](web/src/lib/sync.ts),
  [`sync.test.ts`](web/src/lib/sync.test.ts)).
- **Optimistic concurrency.** Every row carries a version sent as `If-Match`; a stale write gets a 412 instead of
  silently overwriting someone else ([`api/src/lib/concurrency.ts`](api/src/lib/concurrency.ts)).
- **Field-level conflict merge.** When a queued edit conflicts, the user picks per field whether to keep their value
  or the server's ([`web/src/lib/conflictMerge.ts`](web/src/lib/conflictMerge.ts),
  [`conflictMerge.test.ts`](web/src/lib/conflictMerge.test.ts)).
- **Client-side PDF export** of exactly what is on screen: an A3 landscape map with a grouped feature list
  ([`web/src/lib/exportPdf.ts`](web/src/lib/exportPdf.ts), [`exportPdf.test.ts`](web/src/lib/exportPdf.test.ts)).
- **One origin, no CORS.** The SPA and the Express API deploy as one Vercel project, so there is no API URL to get
  wrong ([DEPLOY.md](DEPLOY.md)).
- **Security headers tested in two places.** The CSP and friends in `vercel.json` and the self-hosted nginx config
  must match, and a test fails when they drift ([`web/src/lib/nginxHeaders.test.ts`](web/src/lib/nginxHeaders.test.ts),
  [`web/src/lib/csp.test.ts`](web/src/lib/csp.test.ts)).
- **Point clustering** that keeps every feature in the sidebar counts and the PDF
  ([`web/src/lib/clusters.ts`](web/src/lib/clusters.ts)).

Docs: [architecture](docs/technical/architecture.md) · [API](docs/technical/api.md) ·
[data model](docs/technical/data-model.md) · [vision](docs/product/vision.md) · [roadmap](docs/product/roadmap.md) ·
[deploying](DEPLOY.md).

## Stack

| Layer    | Tech |
|----------|------|
| Frontend | React 18 + Vite + TypeScript, MapLibre GL JS, mapbox-gl-draw, Tailwind, Workbox PWA, Dexie, React Router, Zustand |
| Backend  | Node 20 + Express + TypeScript, node-postgres, Zod, Multer (PDF export is client-side jsPDF) |
| Database | PostgreSQL 16 + PostGIS 3.4 (all geometries SRID 4326) |
| Infra    | Production: Vercel + Supabase (Postgres + Storage). Local: Docker Compose (`db`, `api`, `web`, `nginx`) |

## Local development

### Prerequisites

- Docker Desktop / Docker Engine 24+ with Compose v2
- A Mapbox access token (free tier is fine; see below). Esri imagery works without one.
- ~1 GB free disk for the images

### Get a Mapbox token

1. Sign up at <https://account.mapbox.com/>.
2. Open <https://account.mapbox.com/access-tokens/>.
3. Copy the **default public token** (`pk.…`) or create a new one with the
   default public scopes.
4. Paste it into `.env` as `MAPBOX_TOKEN`.

### Env setup

```bash
cp .env.example .env
# edit .env and set MAPBOX_TOKEN=pk.your_real_token
```

| Var | Purpose | Default |
|-----|---------|---------|
| `DATABASE_URL` | Postgres DSN used by the API | `postgres://poly:poly@db:5432/poly_tracker` |
| `MAPBOX_TOKEN` | Mapbox satellite tiles + PDF export | none (required for Mapbox) |
| `API_PORT` | API listen port | `3001` |
| `WEB_PORT` | Vite dev server port | `5173` |
| `PHOTO_STORAGE_PATH` | Photo upload dir in the api container | `/data/photos` |

### First run

```bash
docker compose up --build
```

Then open **<http://localhost:8080>** (nginx single-origin entrypoint).

- The web app shows an empty farm list with a **Create farm** button.
- Create a farm, click it: a satellite map centred on Australia opens with
  the draw toolbar (point / line / polygon / trash) on the top-left.
- Drawn polygons become paddocks, lines become poly runs, points become
  features. They persist via the API into PostGIS.

Direct service ports (bypassing nginx) are also exposed: web `:5173`,
api `:3001`, db `:5432`.

### Dev vs prod compose

- **Dev** (above): `docker compose up --build` runs the Vite dev server with HMR
  behind nginx, source bind-mounted.
- **Prod**: `docker compose -f docker-compose.prod.yml up --build` is a
  self-contained stack that serves the **built** PWA (the `web` image's
  `prod` nginx stage) at <http://localhost:8080>, `/api` proxied, SPA
  deep-link fallback, service worker active. Pass `MAPBOX_TOKEN` in the
  environment to bake the Mapbox basemap (Esri works without it).

### Dev workflow

- Source is bind-mounted; Vite HMR and `tsx watch` reload on change.
- `docker compose logs -f api` / `web` to tail a service.
- Typecheck locally without Docker:
  ```bash
  cd api && npm install && npm run typecheck
  cd web && npm install && npm run typecheck
  ```
- DB schema lives in `db/init/*.sql` and runs **only on first volume init**.
  After a schema change: `docker compose down -v && docker compose up --build`
  (this wipes data, fine pre-production).

### PDF export

Fully client-side (jsPDF): the **Export PDF** button captures the live
MapLibre canvas exactly as shown (current centre/zoom/basemap + all rendered
features) and builds an A3-landscape PDF with a header and a grouped feature
list. Nothing is rendered on the server; the export always matches the on-screen view.

### Offline

- The Workbox service worker precaches the app shell and caches Mapbox tiles
  (StaleWhileRevalidate, ~100 tiles/zoom) plus API GETs.
- Mutations made offline are queued in IndexedDB (Dexie) and replayed
  oldest-first on reconnect. Conflict policy: server-wins (logged).
- An online/offline badge with the pending-mutation count is in the header;
  manual sync + queue controls live in **Settings**.

## Self-hosting

Production is Vercel + Supabase. Running the whole stack on your own machine, the matching nginx security headers,
and exposing it through a Cloudflare tunnel are in
[DEPLOY.md: Self-hosting instead of Vercel](DEPLOY.md#self-hosting-instead-of-vercel).

## Repo layout

Key entrypoints: `api/src/index.ts`,
`web/src/main.tsx`, `db/init/02_schema.sql`, `nginx/nginx.conf`.
