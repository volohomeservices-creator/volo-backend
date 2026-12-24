import { supabaseAdmin } from '@/lib/supabase-server';
import { photoBucket, publicPhotoUrl, retentionMs } from './work-photos';

const batch = 100;
const proofName = /^(before|after)_(\d{13})_([a-f0-9-]{36})_[a-f0-9-]{36}\.webp$/;

// Match only worker-generated paths, including the previous app versions.
// Customer booking attachments share this bucket and table.
export function expiredProofPath(row: { booking_id: string; image_url: string; created_at: string }, cutoff: number) {
  const prefix = publicPhotoUrl('work-proof/').split('work-proof/')[0];
  if (!row.image_url.startsWith(prefix)) return;
  const path = row.image_url.slice(prefix.length);
  const [folder, file, extra] = path.split('/');
  if (!file || extra !== undefined) return;
  const match = proofName.exec(file);
  if (folder === 'work-proof' && match?.[3] === row.booking_id && Number(match[2]) <= cutoff) return path;
  if (!(Date.parse(row.created_at) <= cutoff)) return;
  if (folder === 'booking_' + row.booking_id && /^(before|after|proof)_\d+_\d+\.(webp|jpg)$/.test(file)) return path;
  if (/^worker_[\da-f-]{36}$|^worker_verification$/.test(folder) &&
      file.startsWith('job_' + row.booking_id + '_completion_') && /_completion_\d+\.webp$/.test(file)) return path;
}

export async function purgeWorkPhotos(now = Date.now()) {
  const cutoff = now - retentionMs;
  const bucket = photoBucket();
  // Delete storage first. Failed deletes retain their rows for the next run.
  let cursor = '';
  for (;;) {
    let query = supabaseAdmin.from('booking_images').select('id,booking_id,image_url,created_at')
      .or('image_url.like.*/work-proof/*,image_url.like.*/booking_*,image_url.like.*/worker_*')
      .order('id').limit(batch);
    if (cursor) query = query.gt('id', cursor);
    const { data, error } = await query;
    if (error) throw error;
    const expired = data.map(row => ({ id: row.id, path: expiredProofPath(row, cutoff) })).filter(row => row.path);
    if (expired.length) {
      const removed = await bucket.remove(expired.map(row => row.path));
      if (removed.error) throw removed.error;
      const deleted = await supabaseAdmin.from('booking_images').delete().in('id', expired.map(row => row.id));
      if (deleted.error) throw deleted.error;
    }
    if (data.length < batch) break;
    cursor = data[data.length - 1].id;
  }

  // Also clear abandoned uploads, e.g. when the worker never submitted a PIN.
  let offset = 0;
  for (;;) {
    const { data, error } = await bucket.list('work-proof', { limit: batch, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw error;
    const paths = data.filter(file => Number(proofName.exec(file.name)?.[2]) <= cutoff)
      .map(file => 'work-proof/' + file.name);
    if (paths.length) {
      const removed = await bucket.remove(paths);
      if (removed.error) throw removed.error;
    }
    if (data.length < batch) break;
    offset += data.length - paths.length;
  }
}
