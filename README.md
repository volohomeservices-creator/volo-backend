# VOLO Backend API Service

Next.js 16 Production Backend API Server for VOLO Home Services.

## Tech Stack
- Next.js 16 (App Router / Route Handlers)
- Firebase Admin SDK (Firestore, Auth, Messaging)
- Supabase (PostgreSQL, Storage)
- Razorpay API (Payments & Webhooks)
- OpenStreetMap / OSRM & Google Maps Hybrid Routing

## Environment Setup
1. Copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```
2. Populate the environment variables in `.env.local`.

## Development
```bash
npm install
npm run dev
```

## Production Build & Start
```bash
npm run build
npm run start
```

## Hostinger source deployment

Use Node.js 24 and the backend repository root (apps/backend in the monorepo).
Install dependencies including build tools, run `npm run build`, and use
`server.js` as the startup file (`npm start`). The launcher uses the host's
PORT and the generated Next standalone server. Keep the entire .next/standalone
directory. For a standalone-only upload, start the generated server.js directly.

Configure production variables in the host before building and at runtime.
Keep service keys out of Git. The build checks the isolated output for missing
dependencies and verifies signed-out partner responses. Expected 401s during
these checks are normal. After deployment check /api/health for HTTP 200,
then sign in with a test partner and check dashboard, KYC, alerts and settlements.

## Worker photo retention

The worker uploads 1–10 before photos while the booking is ARRIVED, then submits their URLs with the customer PIN. Completion requires 1–10 after photos uploaded while IN_PROGRESS. The upload endpoint writes WebP files to the existing booking-images bucket. Both transitions save the selected URLs to booking_images before updating the booking.

Production startup through `node server.js` enables cleanup on startup and every hour. The first run includes existing worker proof photos. New files expire 15 days from upload, including unsubmitted uploads. Older recognized worker photos use booking_images.created_at. Cleanup removes files before deleting their rows and skips customer attachments. If the server is offline, the next startup catches up. Check server logs for “Work photo cleanup failed” if a run fails.

Set `VOLO_PHOTO_CLEANUP=0` for a preview using the production launcher. If using a different long-running production launcher, set `VOLO_PHOTO_CLEANUP=1` at runtime on one instance. Keep cleanup disabled during builds.

## Instant assignment deadline

An instant booking awaiting acceptance expires 24 hours from bookings.created_at. Sending an offer never restarts this clock. Scheduled bookings and accepted work keep their existing lifecycle.

Apply packages/shared-lib/supabase/migrations/083_instant_assignment_expiry.sql from the monorepo root after migration 082. Deploy the updated backend and admin frontend together. The production launcher enables VOLO_INSTANT_EXPIRY=1 by default. Set it to 0 in previews. The expiry task runs on startup and once a minute, processing at most 200 bookings and 200 payments per run. API and database checks reject late assignments between runs.

Before enabling the task, review the backlog, including historical wallet refunds made outside the normal payment records. The first run will also cancel older waiting orders and credit successful online payments to customer wallets. It does not issue a gateway refund. Check for “Instant assignment expiry failed” in backend logs.

```sql
SELECT b.id, b.status, b.created_at, b.worker_id, p.id AS payment_id, p.amount, p.status AS payment_status
FROM bookings b LEFT JOIN payments p ON p.booking_id = b.id
WHERE b.booking_type = 'INSTANT' AND b.created_at <= now() - interval '24 hours'
  AND b.status IN ('PENDING_ASSIGNMENT','MANUAL_ASSIGNMENT_REQUIRED','WORKER_ASSIGNED','WORKER_REJECTED')
ORDER BY b.created_at;
```
