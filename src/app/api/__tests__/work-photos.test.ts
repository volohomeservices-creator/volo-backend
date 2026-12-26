import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { POST as upload } from '../upload/route';
import { POST as start } from '../worker/jobs/[id]/verify-otp/route';
import { PATCH as complete } from '../worker/jobs/[id]/status/route';
import { purgeWorkPhotos } from '../_shared/photo-retention';
import { retentionMs } from '../_shared/work-photos';

vi.mock('@/lib/auth', () => ({ requireRole: () => ({ user_id: 'worker' }) }));
vi.mock('@/lib/payment-service', () => ({ finalizeBookingFinancials: () => true }));
vi.mock('@/lib/assignment-engine', () => ({}));
vi.mock('@/lib/audit', () => ({ logAuditAction: vi.fn() }));
vi.mock('@/lib/notification-dispatcher', () => ({ dispatchNotification: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({ supabaseAdmin: { from: () => db, storage: { from: () => bucket } } }));

const id = crypto.randomUUID();
const params = Promise.resolve({ id });
const url = (path: string) => 'https://example.org/booking-images/' + path;
const photo = (stage: string, time = Date.now()) => stage + '_' + time + '_' + id + '_' + crypto.randomUUID() + '.webp';
let status: string;
let mode: string;
const booking = () => ({ data: { id, status, payment_mode: mode, worker_id: 'worker', otp: '1234' } });
const db = {
  select: () => db, eq: () => db, single: booking, maybeSingle: vi.fn(booking),
  update: vi.fn(() => db), insert: vi.fn(), delete: () => db, in: vi.fn(),
  or: () => db, order: () => db, limit: vi.fn(),
};
const bucket = {
  getPublicUrl: (path: string) => ({ data: { publicUrl: url(path) } }),
  info: vi.fn(), remove: vi.fn(), list: vi.fn(),
  upload: vi.fn((path: string, _bytes: Buffer) => ({ data: { path } })),
};

beforeEach(() => {
  vi.clearAllMocks();
  status = 'ARRIVED';
  mode = 'COD';
  db.insert.mockResolvedValue({});
  db.in.mockResolvedValue({});
  bucket.info.mockResolvedValue({ data: { contentType: 'image/webp', size: 20 } });
  bucket.remove.mockResolvedValue({});
  bucket.list.mockResolvedValue({ data: [] });
});

it.each([undefined, null, '', -1, 1.234, 100000000, 123.45])('validates material cost %s before billing', async materialCost => {
  status = 'IN_PROGRESS';
  const response = await complete(new Request('http://localhost', {
    method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED', materialCost, imageUrls: [url('work-proof/' + photo('after'))] }),
  }), { params });
  if (materialCost === 123.45) {
    expect(response.status).toBe(200);
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'COMPLETED', material_cost: materialCost }));
  } else {
    expect(response.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  }
});

for (const stage of ['before', 'after']) {
  describe(stage, () => {
    beforeEach(() => { status = stage === 'before' ? 'ARRIVED' : 'IN_PROGRESS'; });
    const submit = (urls: string[], otp = '1234') => {
      const body = stage === 'before' ? { otp, beforeImageUrls: urls } : { status: 'COMPLETED', materialCost: 0, imageUrls: urls };
      return (stage === 'before' ? start : complete)(new Request('http://localhost', {
        method: stage === 'before' ? 'POST' : 'PATCH', body: JSON.stringify(body),
      }), { params });
    };
    const photos = (count: number) => Array.from({ length: count }, () => url('work-proof/' + photo(stage)));
    it.each([0, 1, 10, 11])('checks %i photos', async n => {
      const valid = n === 1 || n === 10;
      expect((await submit(photos(n))).status).toBe(valid ? 200 : 400);
      if (valid) expect(db.insert.mock.calls[0][0]).toHaveLength(n);
      else expect(db.update).not.toHaveBeenCalled();
    });
    it('rejects wrong job, wrong stage, missing file, or invalid input', async () => {
      const [valid] = photos(1);
      for (const bad of ['fake', valid.replace(id, crypto.randomUUID()), valid.replace(stage, 'wrong')]) {
        expect((await submit([bad])).status).toBe(400);
      }
      bucket.info.mockResolvedValueOnce({ error: 'missing' });
      expect((await submit([valid])).status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });
    it('blocks unpaid online work before storing proof or changing status', async () => {
      mode = 'ONLINE';
      expect((await submit(photos(1))).status).toBe(409);
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });
    it('blocks status changes when proof cannot be saved', async () => {
      db.insert.mockResolvedValueOnce({ error: 'failure' });
      expect((await submit(photos(1))).status).toBe(500);
      expect(db.update).not.toHaveBeenCalled();
    });
    it('removes only its own rows after a concurrent status change', async () => {
      db.maybeSingle.mockResolvedValueOnce({ data: null } as any);
      expect((await submit(photos(2))).status).toBe(409);
      const ids = db.insert.mock.calls[0][0].map((row: { id: string }) => row.id);
      expect(db.in).toHaveBeenCalledWith('id', ids);
    });
    it('blocks out-of-order transitions', async () => {
      status = 'ON_THE_WAY';
      expect((await submit(photos(1))).status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });
    if (stage === 'before') it('allows a PIN retry using the same uploaded photos', async () => {
      const urls = photos(2);
      expect((await submit(urls, '9999')).status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
      expect((await submit(urls)).status).toBe(200);
    });
  });
}

it('converts real PNG bytes to WebP and enforces stage on upload', async () => {
  const png = await sharp({ create: { width: 1500, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)]), 'photo.png');
  form.append('bucket', 'booking-images');
  form.append('path', 'booking_' + id + '/before_123_1.webp');
  const send = () => upload(new Request('http://localhost', { method: 'POST', body: form }));
  expect((await send()).status).toBe(200);
  const [path, bytes] = bucket.upload.mock.calls[0];
  expect(path).toMatch(/^work-proof\/before_/);
  expect(await sharp(bytes).metadata()).toMatchObject({ format: 'webp', width: 1280 });
  status = 'IN_PROGRESS';
  expect((await send()).status).toBe(403);
});

it('deletes expired work photos and abandoned uploads while retaining other files', async () => {
  const now = Date.now();
  const old = photo('before', now - retentionMs);
  const orphan = photo('after', now - retentionMs - 1);
  const fresh = photo('after', now - retentionMs + 1);
  const data = ['work-proof/' + old, 'work-proof/' + fresh, 'temp_customer/x.webp', 'booking_' + id + '/after_123_1.jpg']
    .map((path, index) => ({ id: index, image_url: url(path), booking_id: id, created_at: new Date(0).toISOString() }));
  db.limit.mockResolvedValue({ data });
  bucket.list.mockResolvedValue({ data: [{ name: orphan }, { name: fresh }] });
  bucket.remove.mockResolvedValueOnce({ error: new Error('storage failed') });
  await expect(purgeWorkPhotos(now)).rejects.toThrow('storage failed');
  expect(db.in).not.toHaveBeenCalled();
  await purgeWorkPhotos(now);
  expect(bucket.remove).toHaveBeenCalledWith(['work-proof/' + old, 'booking_' + id + '/after_123_1.jpg']);
  expect(db.in).toHaveBeenCalledWith('id', [0, 3]);
  expect(bucket.remove).toHaveBeenLastCalledWith(['work-proof/' + orphan]);
});
