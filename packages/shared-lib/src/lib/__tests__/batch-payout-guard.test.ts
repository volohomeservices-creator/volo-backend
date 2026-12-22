import { expect, it, vi } from 'vitest';
import { PayoutService } from '../payouts/payout-service';

const mocks = vi.hoisted(() => ({ from: vi.fn(), send: vi.fn(), notify: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('../supabase-server', () => ({supabaseAdmin: {from: mocks.from}}));
vi.mock('../notification-dispatcher', () => ({dispatchNotification: mocks.notify}));
vi.mock('../audit', () => ({logAuditAction: vi.fn()}));
vi.mock('../payouts/payout-provider', () => ({
  DefaultPayoutProvider: class {
    createContact = async () => 'contact';
    createFundAccount = async () => 'account';
    createPayout = mocks.send;
  }
}));

function setup() {
  vi.clearAllMocks();
  const row: Record<string, unknown> = {
    id: 'p', status: 'READY_FOR_PAYOUT', worker_id: 'w', settlement_batch_id: 'b',
    updated_at: '2026-01-01', amount: 85, retry_count: 0, execution_lock_until: null
  };
  mocks.from.mockImplementation((table: string) => {
    let patch: Record<string, unknown> | undefined;
    const filters: [string, unknown][] = [];
    let unlocked = false;
    return {
      select() { return this; },
      eq(field: string, value: unknown) { filters.push([field, value]); return this; },
      neq() { return this; },
      or() { unlocked = true; return this; },
      insert() { return {}; },
      update(data: Record<string, unknown>) { patch = data; return this; },
      single() { return {data:{id:'b'}}; },
      maybeSingle() { return this; },
      then(resolve: (value: unknown) => void) {
        if (table !== 'payouts') return resolve({data:{id:'a'}});
        if (!patch) return resolve({data:[{...row}]});
        if ((unlocked && row.execution_lock_until) || filters.some(([k,v]) => row[k] !== v)) {
          return resolve({data:null});
        }
        Object.assign(row, patch);
        resolve({data:{id:'p'}});
      }
    };
  });
  return row;
}
const execute = () => PayoutService.executePayoutsForBatch('b','admin');

it('allows only one transfer for concurrent execution and ignores later replays', async () => {
  const row = setup();
  mocks.send.mockResolvedValueOnce({providerPayoutId:'ref',status:'processed'});
  await Promise.all([execute(), execute()]);
  await execute();
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(row.status).toBe('PAID');
});

it('keeps a transfer with an uncertain response out of the retry queue', async () => {
  const row = setup();
  mocks.send.mockRejectedValueOnce(Object.assign(new Error('simulated timeout'), {isUncertain:true,transferId:'pending'}));
  await execute();
  await execute();
  expect(row.status).toBe('PROCESSING');
  expect(row.provider_reference).toBe('pending');
  expect(mocks.send).toHaveBeenCalledOnce();
});
