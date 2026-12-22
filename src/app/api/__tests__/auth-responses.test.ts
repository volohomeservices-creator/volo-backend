import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { authErrorResponse } from '../_shared/auth-error';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/session', () => ({
  verifySessionCookie: async () => ({ user_id: 'fixture', role: 'unrelated' }),
}));
vi.mock('@/lib/supabase-server', () => ({
  supabaseAdmin: new Proxy({}, { get() { throw new Error('Unexpected database access'); } }),
}));
vi.mock('@/lib/firebase-admin', () => ({}));

afterEach(() => vi.unstubAllGlobals());

const routes = [
  { path: 'admin/banners/[id]', methods: ['GET', 'PUT', 'DELETE'], load: () => import('../admin/banners/[id]/route') },
  { path: 'admin/banners', methods: ['GET', 'POST'], load: () => import('../admin/banners/route') },
  { path: 'admin/customers/[id]/refund', methods: ['POST'], load: () => import('../admin/customers/[id]/refund/route') },
  { path: 'admin/disputes/[id]', methods: ['PATCH'], load: () => import('../admin/disputes/[id]/route') },
  { path: 'admin/disputes', methods: ['GET'], load: () => import('../admin/disputes/route') },
  { path: 'admin/operations', methods: ['POST'], load: () => import('../admin/operations/route') },
  { path: 'admin/payments', methods: ['GET'], load: () => import('../admin/payments/route') },
  { path: 'admin/push-notify/segment', methods: ['POST'], load: () => import('../admin/push-notify/segment/route') },
  { path: 'admin/reviews/[id]', methods: ['PATCH', 'DELETE'], load: () => import('../admin/reviews/[id]/route') },
  { path: 'admin/reviews', methods: ['GET'], load: () => import('../admin/reviews/route') },
  { path: 'admin/settlements/direct-payout', methods: ['GET'], load: () => import('../admin/settlements/direct-payout/route') },
  { path: 'admin/settlements', methods: ['POST', 'PATCH'], load: () => import('../admin/settlements/route') },
  { path: 'admin/sos/active', methods: ['GET', 'PATCH'], load: () => import('../admin/sos/active/route') },
  { path: 'admin/staff/[id]', methods: ['PATCH', 'DELETE'], load: () => import('../admin/staff/[id]/route') },
  { path: 'admin/staff', methods: ['GET', 'POST'], load: () => import('../admin/staff/route') },
  { path: 'admin/workers/[id]/location-history', methods: ['GET'], load: () => import('../admin/workers/[id]/location-history/route') },
  { path: 'admin/workers/[id]/strikes', methods: ['GET', 'POST'], load: () => import('../admin/workers/[id]/strikes/route') },
  { path: 'customer/favorites', methods: ['GET', 'POST'], load: () => import('../customer/favorites/route') },
  { path: 'customer/rewards', methods: ['GET', 'POST'], load: () => import('../customer/rewards/route') },
  { path: 'sos', methods: ['POST'], load: () => import('../sos/route') },
  { path: 'worker/bank-accounts/detect', methods: ['GET'], load: () => import('../worker/bank-accounts/detect/route') },
  { path: 'worker/bank-accounts/ifsc', methods: ['GET'], load: () => import('../worker/bank-accounts/ifsc/route') },
  { path: 'worker/bank-accounts', methods: ['GET', 'POST', 'PATCH'], load: () => import('../worker/bank-accounts/route') },
];

type Handler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

for (const { path, methods, load } of routes) {
  for (const method of methods) {
    // SOS requires a session but permits any signed-in role.
    for (const status of path === 'sos' ? [401] : [401, 403]) {
      it(`${method} ${path} returns ${status}`, async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network access')));
        const handlers = await load() as unknown as Record<string, Handler>;
        const request = new NextRequest('http://localhost/api/' + path.replace('[id]', 'fixture'), {
          method, headers: status === 403 ? { Authorization: 'Bearer fixture' } : {},
        });
        const response = await handlers[method](request, { params: Promise.resolve({ id: 'fixture' }) });
        expect(response.status).toBe(status);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ error: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' });
      });
    }
  }
}

it('leaves server and provider errors with the existing handler', () => {
  expect(authErrorResponse(new Error('Database unavailable'))).toBeNull();
  expect(authErrorResponse(Object.assign(new Error('Provider error'), { status: 401 }))).toBeNull();
});
