# Valley Toner Supply: Customer Reorder Portal (Netlify)

The Valley Toner Supply reorder portal, rebuilt from the original Python app to run entirely on **Netlify**.
Customers sign in with an emailed link, see the products assigned to them at their own pricing,
reorder, and pay through Stripe Checkout. Admins create customers and products in the portal, and
every product and price is kept in step with Stripe automatically.

**QuickBooks is "coming soon".** It's off unless `QBO_ENABLED=true` (with its keys set). While off,
its pages show a placeholder, paid orders carry no QuickBooks status, and nothing waits on it.

## Stack

| Piece | Choice |
| --- | --- |
| App | TypeScript, [Astro](https://astro.build) in server mode, the original `portal.css` / `portal.js` |
| Hosting | Netlify: pages and API routes run as Netlify Functions, static files on the CDN |
| Background work | Netlify Scheduled Function `qbo-sync`, every 10 minutes |
| Database | Postgres via `pg` (Neon / Netlify DB in production, any Postgres locally) |
| Login | Email magic link (Resend) + signed httpOnly session cookie |
| Payments | Stripe Checkout (hosted) + webhook |
| Catalog sync | Portal products and prices mirrored to Stripe Products and Prices |
| Accounting | QuickBooks Online REST API (OAuth2, Change Data Capture, SalesReceipt). Coming soon: off unless `QBO_ENABLED=true` |

## Layout

```
src/
  middleware.ts       CSRF check, loads the signed-in user, gates customer/admin areas, security headers
  lib/
    config.ts         environment variables (.env locally)
    db.ts             Postgres pool + helpers (plain SQL)
    money.ts          money math in integer cents, cart parsing (unit tested)
    auth.ts           magic links, session cookie
    limits.ts         rate limits and locks stored in Postgres (functions share no memory)
    orders.ts         catalog, order history, order creation (always scoped by customer)
    stripe.ts         Checkout Session + webhook handling
    stripe-catalog.ts portal products/prices -> Stripe Products/Prices, with retries (unit tested)
    products.ts       product form parsing, saves with change history, customer assignment
    customers.ts      customer form parsing
    qbo.ts            QuickBooks OAuth, resumable import, change polling, SalesReceipt push
    sync.ts           one sync cycle + post-payment work
    email.ts          Resend emails (printed to the terminal when there's no API key)
  components/         layout, icons, shared page pieces
  pages/              one file per route (customer pages, /admin/*, /qbo/*, /webhooks/stripe)
netlify/functions/
  qbo-sync.mts        scheduled sync every 10 minutes
migrations/           numbered .sql files, applied on every production deploy
scripts/              migrate, create-admin, login-link, seed-demo
tests/                Vitest unit tests (pricing, cart, Stripe catalog sync, forms, QuickBooks payloads)
```

## Run it locally

You need Node 22+ and a Postgres database (a free Neon project, Supabase, or Docker:
`docker run -d -p 5432:5432 -e POSTGRES_USER=vts -e POSTGRES_PASSWORD=vts -e POSTGRES_DB=vts_portal postgres:16`).

```bash
npm install
copy .env.example .env        # macOS/Linux: cp .env.example .env   (then set DATABASE_URL)

neon env pull                 # optional with Neon: writes DATABASE_URL to .env.local (read before .env)
npm run seed-demo             # runs migrations, adds a sample customer + history, prints a sign-in link
npm run create-admin -- you@example.com "Your Name"
npm run dev                   # http://localhost:4321
```

**Test sign-in without email:** run `npm run create-test-users` and set `TEST_LOGIN=true` in `.env`. The
sign-in page then shows **Sign in as test admin** (`test-admin@example.com`) and **Sign in as test
customer** (`test-customer@example.com`, attached to the demo customer). Only those two accounts can
sign in this way. Leave `TEST_LOGIN` unset in production.

Open the link `seed-demo` printed to sign in as the demo customer. For yourself, run
`npm run login-link -- you@example.com`. Without `RESEND_API_KEY`, every email (including sign-in
links) is printed in the terminal.

The scheduled sync doesn't run under `npm run dev`; use **Sync now** on `/admin/qbo` instead.

```bash
npm test                      # unit tests
npm run check                 # type-check
stripe listen --forward-to localhost:4321/webhooks/stripe   # Stripe webhooks locally
```

## Deploy to Netlify

1. Create a Netlify site from this GitHub repo. Leave the base directory empty: the build
   command and publish directory come from `netlify.toml`.
2. **Database:** add Netlify DB (Neon) to the site, which sets `NETLIFY_DATABASE_URL` for you, or
   create a Neon project and set `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct).
   Pick the same region as your functions (Netlify's default is US East, Ohio).
3. Set the environment variables from `.env.example`. Generate `SESSION_SECRET` and
   `TOKEN_ENCRYPTION_KEY` with the command in that file and keep them stable: changing
   `TOKEN_ENCRYPTION_KEY` means reconnecting QuickBooks. Set `BASE_URL=https://portal.<domain>`.
4. Deploy. Production deploys run the migrations before building.
5. Custom domain: add `portal.<domain>` in Netlify and create the DNS record it shows.
6. **Stripe:** add a webhook endpoint `https://portal.<domain>/webhooks/stripe` for
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed` and `checkout.session.expired`, and put its signing secret
   in `STRIPE_WEBHOOK_SECRET`. Choose which payment methods Checkout offers in the Stripe dashboard
   (Settings → Payment methods); the current Stripe SDK no longer takes a card-only option in code.
7. **QuickBooks:** add the redirect URI `https://portal.<domain>/qbo/callback` in the Intuit
   developer portal. Start with `QBO_ENV=sandbox`.
8. **Resend:** verify the sending domain and set `RESEND_API_KEY` / `MAIL_FROM`.
9. Create an admin once from your machine, pointed at the production database:
   `npm run create-admin -- you@example.com "Your Name"`. Sign in, add customers and products, and
   assign products to customers. (Once QuickBooks is switched on: **QuickBooks → Connect → Run full
   import**.)
10. **Stripe key permissions:** a restricted key (`rk_...`) needs Write access to Customers,
   Checkout Sessions, **Products** and **Prices**.

**Deploy previews** use the same environment variables as production unless you scope them. Point
previews at a separate Neon branch and Stripe test keys before relying on them.

## Products and Stripe

- **Admin → Products** creates and edits products (name, SKU, description, list price, OEM
  equivalent, color, page yield). **Archive** instead of delete: Stripe can't delete a Product that
  has Prices, and past orders reference it.
- **Assigning:** on a product's page, add the customers who can order it, optionally at their own
  price (blank = list price). The customer's **Products & prices** page does the same from the
  customer's side. Customers see, and can check out, only products that are assigned to them, have
  their own price, or that they've bought before.
- **Stripe mirror** (`src/lib/stripe-catalog.ts`): each product is a Stripe Product; the list price is
  its default Price (lookup key `vts_p{id}_list`); each customer price is another Price on it
  (`vts_p{id}_c{customer}`). A price change creates a new Price, makes it the default, then archives
  the old one. Edits to Stripe objects in the Stripe Dashboard are overwritten by the next portal edit.
- **How it syncs:** database triggers (`migrations/003_portal_catalog_stripe.sql`) mark a product
  pending on any relevant change. The admin page pushes it right away; failures retry from the
  10-minute job with backoff, and after 5 failures the admin gets an email and a **Sync to Stripe
  now** button. Portal edits never wait on Stripe.
- **Checkout** charges the portal's price. It points at the Stripe Price when that Price has exactly
  the same amount, and otherwise sends the amount inline, so a pending sync never blocks or
  overcharges anyone.
- **Test vs live:** Stripe ids from one mode don't exist in the other. If the key changes mode, the
  next sync of each product creates it fresh in the new mode.

## How it differs from the Python version

- **No always-on server.** The 10-minute sync is a scheduled function, and the Stripe webhook sends
  emails and pushes to QuickBooks before it answers Stripe. If that is cut short, the next scheduled
  run picks the order up.
- **Full import runs in steps.** Functions only run for seconds, so the QuickBooks import saves its
  progress after every page. The admin QuickBooks page keeps it moving while open, and the scheduled
  sync continues it otherwise.
- **Rate limits and locks live in Postgres** (`migrations/002_serverless.sql`), since separate
  function instances share no memory. QuickBooks token refreshes happen under a row lock, so
  parallel functions can't overwrite each other's tokens.
- **Money is integer cents** in code; the database columns are unchanged.
- **Dates** on receipts and order history use Pacific time.
- **QuickBooks tokens** are encrypted with AES-256-GCM instead of Fernet, so a database copied from
  the Python app needs QuickBooks reconnected once.
