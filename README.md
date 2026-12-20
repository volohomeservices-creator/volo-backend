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
