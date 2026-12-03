# STK Push Payment Prompt Console

A lean, single-page M-Pesa STK Push payment prompt system built with **Node.js**, **Express**, and **PostgreSQL (Neon)** — with automatic local **SQLite (`node:sqlite`)** fallback when `DATABASE_URL` is unset — featuring **user profiles with isolated records**, **three ready payment initiation input groups**, `1037` unreachable auto-retry controls, and a live **Transaction Records** table.

## Features

- **User Profiles & Authentication:**
  - Account registration and sign-in (`POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`) backed by `scrypt` password hashing and `HttpOnly` session cookies (`user_sessions`).
  - Per-user data isolation: each operator sees and exports only their own payment prompts and summary metrics (first registered user receives `admin` role and claims any pre-existing unassigned records).
  - Editable operator profile (`PATCH /api/profile`) including full name, business/counter name, contact phone, and custom labels for the 3 prompt slots.
  - Optional per-profile Merchant API key override (`PUT /api/profile/gateway-key`), encrypted at rest with AES-256-GCM (`PROFILE_ENCRYPTION_KEY`), defaulting to the shared `.env` key when unset.
  - Password change (`PUT /api/profile/password`) that automatically revokes other active sessions, active session management (`GET /api/profile/sessions`, `DELETE /api/profile/sessions/:id`), and optional TOTP two-factor authentication (`POST /api/profile/2fa/setup`, `/verify`, `/disable`).
- **Admin Panel (`role=admin`):**
  - Role-based access control protecting `/api/admin/*` endpoints and dedicated `/admin` route & Admin Panel views for admin accounts.
  - Supports environment-seeded superuser bootstrap on startup (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` in `.env`), disabling public first-user admin claiming whenever `ADMIN_EMAIL` is set.
  - Platform-wide overview metrics, operator lifecycle management (create operators, toggle `admin`/`user` roles, suspend/reactivate accounts, reset passwords with session revocation), cross-user date-filterable transaction ledger with CSV export, per-operator **Shift Summary**, inbound webhook logs, and immutable **Audit Log**.
- **Responsive Prompt Decks & Live SSE Updates:** Defaults to 1 deck (up to 4) on mobile and 3-deck sets (up to 12) on desktop, with optional `Order / Invoice #` reference tracking, printable receipt modal, Server-Sent Events (`GET /api/payments/:id/events`) with automatic polling fallback, and `Idempotency-Key` protection.
- **1037 Resilience & Guardrails:**
  - Single-active-`PENDING`-prompt-per-phone guard and `attempt_group_id` double-charge protection.
  - 5-second initial status-check grace delay followed by 3.5s polling.
  - Automatic retry countdown (up to 2 retries with 6s cooldown, **Retry Now**, and **Stop** buttons) when a handset times out with `1037`.
  - Tracks `attempt_number` on records and CSV exports.
- **Receipt Validation & Safe Backfill:** Validates genuine alphanumeric M-Pesa receipt codes (`sanitizeMpesaReceipt`) so descriptive notes are kept in `result_desc` and real receipts can be backfilled via webhook callback or status check.
- **Security Hardening:** Helmet CSP headers, correlation request IDs (`X-Request-Id`), structured JSON logs & optional `ALERT_WEBHOOK_URL` alerts, rate-limited auth and `/api/payments/stk-push` endpoints (with optional Upstash Redis REST store), timing-safe callback token authentication (`?token=...` or `x-callback-token`), optional callback IP allowlist, and zero inline `innerHTML` rendering in the UI.

## Quick Start

Requires **Node.js 22.5+** (tested on Node 24).

```bash
npm install
npm run db:migrate   # Optional standalone migration (Postgres/SQLite)
npm start
```

Open `http://localhost:3000` and click **Create Profile** to register your first operator account.

## Connecting Webhook Callbacks

1. Expose your server over HTTPS (for example via `ngrok http 3000`, Cloudflare Tunnel, or your production domain).
2. Configure your gateway callback URL as:
   ```text
   https://your-domain/api/payments/callback?token=<your-CALLBACK_AUTH_TOKEN>
   ```
3. Even without an inbound webhook tunnel during local testing, frontend polling (`GET /api/payments/:id`) and the **Check Status** / **Fetch Receipt** buttons sync status and backfill genuine M-Pesa receipt codes.

## Deploy to Vercel

This project includes a serverless Express entrypoint ([index.js](index.js)) and [vercel.json](vercel.json) configured with Fluid Compute (`fra1` region near Neon `eu-central-1`), CDN security headers for `public/`, and a Vercel Schedule (`POST /api/internal/reconcile` every 15 minutes).

1. Authenticate and link the project:
   ```bash
   vercel login
   vercel link
   ```
2. Add your Production environment variables (`DATABASE_URL`, `DATABASE_URL_POOLED`, `PAYMENT_PROVIDER`, gateway API key, `PROFILE_ENCRYPTION_KEY`, `CALLBACK_AUTH_TOKEN`, `CRON_SECRET`, and optionally `ADMIN_EMAIL` / `ADMIN_PASSWORD`) in the Vercel Dashboard or via `vercel env add`.
3. Deploy to production:
   ```bash
   vercel --prod
   ```
4. Point your payment gateway callback URL to:
   ```text
   https://<your-vercel-domain>/api/payments/callback?token=<your-CALLBACK_AUTH_TOKEN>
   ```

## Running Tests

```bash
npm test
```
