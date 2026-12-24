import { supabaseAdmin } from '@/lib/supabase-server';

export const retentionMs = 15 * 86400000;
export const photoBucket = () => supabaseAdmin.storage.from('booking-images');
export const publicPhotoUrl = (path: string): string => photoBucket().getPublicUrl(path).data.publicUrl;

export function photoError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

// Only accept canonical storage URLs returned by the worker upload endpoint.
export async function saveWorkPhotos(id: string, stage: 'before' | 'after', urls: string[]) {
  if (!urls.length || urls.length > 10 || new Set(urls).size !== urls.length) {
    throw photoError('Upload 1–10 distinct work photos.');
  }
  await Promise.all(urls.map(async url => {
    const name = url.split('/').pop() || '';
    const path = 'work-proof/' + name;
    const match = /^(before|after)_(\d{13})_([\da-f-]{36})_([\da-f-]{36})\.webp$/.exec(name);
    if (!match || match[3] !== id || match[1] !== stage ||
        Number(match[2]) <= Date.now() - retentionMs || url !== publicPhotoUrl(path)) {
      throw photoError('Upload valid ' + stage + '-work photos for this job.');
    }
    const { data, error } = await photoBucket().info(path);
    if (error || (data?.contentType ?? data?.metadata?.mimetype) !== 'image/webp' || !(data?.size ?? data?.metadata?.size)) {
      throw photoError('Photo unavailable. Please upload it again.');
    }
  }));
  const rows = urls.map(image_url => ({ id: crypto.randomUUID(), booking_id: id, image_url }));
  const { error } = await supabaseAdmin.from('booking_images').insert(rows);
  if (error) throw photoError('Could not save work photos. Please try again.', 500);
  // A concurrent transition may win the conditional update. Undo only our rows.
  return async () => {
    const { error } = await supabaseAdmin.from('booking_images').delete().in('id', rows.map(row => row.id));
    if (error) console.error('Work photo rollback failed', error);
  };
}
