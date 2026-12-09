# ABPS Books

Institutional textbook distribution and online bookstore for Aditya Birla Public School campuses.
Customers (parents, students, schools) browse an approved catalogue and order books for home or
campus delivery; staff manage the catalogue, branch-level stock, orders, procurement and shipments.

> Payments are out of scope for the current development phase. The payment code paths exist but
> have not been changed or certified; do not treat them as production-ready.

## Architecture

```
Browser (React 19 client components, React contexts)
   │  fetch /api/*
   ▼
Next.js App Router route handlers   src/app/api/**/route.ts
   │  auth: extractAuthContext → requireAuth / requireRole / branch scope
   ▼
Services (business rules)           src/server/services
   ▼
Repositories (Drizzle queries/transactions)  src/server/repositories
   ▼
PostgreSQL (Supabase)               schema: src/db/schema, migrations: drizzle/migrations
```

- **Authentication**: Supabase Auth (cookie or bearer session) resolved server-side in
  `src/server/auth/session.ts`; business roles live in PostgreSQL. Development-only identity headers
  (`x-user-id`, `x-user-role`, `x-user-email`) are ignored in production.
- **Roles**: `admin` (central), `branch_admin`, `warehouse`, `sales` (branch-scoped staff), `customer`.
- **Validation**: Zod schemas in `src/server/validation`. Errors use a single envelope:
  `{ success: true, data }` or `{ success: false, error: { message, code, details } }`.

## Technology stack

Next.js 16 (App Router) · React 19 · TypeScript 5 · Tailwind CSS 4 · PostgreSQL + Drizzle ORM
(`postgres.js` driver) · Supabase Auth · Zod 4 · Node test runner via `tsx`.

## Installation

Requires Node.js 24 (CI uses 24) and npm.

```bash
npm ci
cp .env.example .env.local   # then fill in real values — never commit .env.local
npm run dev                  # http://localhost:3000
```

## Environment configuration

See `.env.example` (template, no real values) and [docs/DEPLOYMENT_SECURITY.md](docs/DEPLOYMENT_SECURITY.md).

| Variable | Exposure | Required |
| --- | --- | --- |
| `DATABASE_URL` | server only | always |
| `SUPABASE_SERVICE_ROLE_KEY` | server only, **secret** | production |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | browser | production |
| `NEXT_PUBLIC_SITE_URL` | browser | production (https) |
| `DATABASE_POOL_MAX` | server only | optional |
| `ORDER_SHIPPING_FLAT_FEE`, `ORDER_FREE_SHIPPING_MIN_ITEMS_TOTAL`, `ORDER_TAX_RATE_PERCENT`, `ORDER_PRICES_INCLUDE_TAX` | server only | optional, see [docs/ORDER_PRICING.md](docs/ORDER_PRICING.md) |
| `TEST_DATABASE_URL` | test only | integration tests (localhost database) |

Missing or invalid configuration is reported at server start by name (never value) and fails
closed where it is used; there are no placeholder fallbacks.

## Development commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build / serve |
| `npm run lint` | ESLint |
| `npx tsc --noEmit` | Type check |
| `npm test` | All unit/route tests (`tests/**/*.test.ts`) |
| `npm run db:generate` | Generate a migration from schema changes (writes files only) |
| `npm run db:migrate` | Apply pending migrations to `DATABASE_URL` |
| `npm run db:seed`, `db:seed:staging`, `db:seed:staging:catalog` | Seed scripts (non-production) |
| `npm run admin:provision` | Provision an administrator account |

## Database migration procedure

1. Change the schema in `src/db/schema`, run `npm run db:generate`, review the SQL in `drizzle/migrations`.
2. Back up the target database.
3. Run any documented pre-flight checks (e.g. [docs/INVENTORY_RESERVATION.md](docs/INVENTORY_RESERVATION.md) for `0004`).
4. Apply with `npm run db:migrate` — **staging first, then production**.
5. Deploy the application build that depends on the migration.

Never use `drizzle-kit push` (`npm run db:push`) against shared or production databases, and never
reset or truncate production data.

## Tests

```bash
npm test                                   # full suite; DB-backed suite skips without TEST_DATABASE_URL
```

PostgreSQL concurrency/integration suite (isolated local database only; the runner refuses
non-localhost hosts):

```bash
# start a disposable postgres on localhost, then:
TEST_DATABASE_URL=postgresql://postgres:<password>@localhost:5432/abps_books_test npx tsx scripts/migrate-test-database.ts
TEST_DATABASE_URL=... npx tsx --test tests/postgres-concurrency.integration.test.ts
```

Coverage areas: catalogue visibility, authentication & authorization, branch isolation, inventory
reservation, order consistency, catalogue import (CSV/XLSX), pricing, customer data ownership,
environment/secret handling.

## Main application modules

| Area | UI | API | Service |
| --- | --- | --- | --- |
| Storefront & catalogue | `src/app/(customer)` | `/api/products`, `/api/categories` | `products`, `catalog-visibility` |
| Cart & checkout | `(customer)/cart`, `/checkout` | `/api/orders`, `/api/orders/quote` | `orders`, `order-pricing` |
| Orders & tracking | `(customer)/orders`, `/admin/orders` | `/api/orders/[id]`, `/status`, `/tracking` | `orders` |
| Branches | `/admin/branches` | `/api/branches` | `branches` |
| Inventory | `/admin/inventory` | `/api/inventory`, `/adjust`, `/movements` | `inventory` |
| Catalogue import | `/admin/products/import` | `/api/admin/catalog/import` | `catalog-import` |
| Procurement | `/admin/suppliers`, `/admin/purchase-orders` | `/api/suppliers`, `/api/purchase-orders` | `suppliers`, `purchase-orders` |
| Shipments | `/admin/shipments` | `/api/shipments` | `shipments` |
| Customers & accounts | `(customer)/profile`, `/admin/customers` | `/api/customers`, `/api/auth/me` | `customers`, `auth` |
| Audit & notifications | `/admin/audit-logs`, `/admin/notifications` | `/api/audit-logs`, `/api/notifications` | `audit`, `notifications` |

Mobile app (Expo) lives in `apps/mobile` with its own tooling.

## API structure

REST-style route handlers under `src/app/api`. All non-public routes require authentication;
staff routes check roles and branch scope server-side (customers are always scoped to their own
records). List endpoints accept `page` and `pageSize` (max 100). Clients never send prices: order
amounts are recalculated from the database on every request.

## Security guidelines

- Never commit `.env*` files except `.env.example`; never put secrets in `NEXT_PUBLIC_*` variables.
- The Supabase service-role key is server-only (`src/server/env.ts`); never import server modules
  into client components.
- Authorization is enforced in services/route handlers, not in the UI.
- Never log secret values; configuration errors name variables only.
- Rotate any credential that may have been exposed.

## Deployment procedure

1. CI (`.github/workflows/ci.yml`) must pass: install, type check, lint, tests, build. CI never deploys.
2. Configure the environment variables above in the hosting provider (production and preview).
3. Apply pending migrations to staging, verify, then production (see above).
4. Deploy to staging/preview, smoke-test sign-in, catalogue, checkout quote and admin pages.
5. Promote to production manually.

## Documentation

- [docs/CATALOG_IMPORT_SPECIFICATION.md](docs/CATALOG_IMPORT_SPECIFICATION.md)
- [docs/INVENTORY_RESERVATION.md](docs/INVENTORY_RESERVATION.md)
- [docs/ORDER_PRICING.md](docs/ORDER_PRICING.md)
- [docs/DEPLOYMENT_SECURITY.md](docs/DEPLOYMENT_SECURITY.md)
