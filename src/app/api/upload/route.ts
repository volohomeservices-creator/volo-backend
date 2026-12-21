import { requireRole } from '@/lib/auth';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function POST(request: Request) {
  try {
    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const bucket = (formData.get('bucket') as string) || 'booking-images';
    let path = formData.get('path') as string;

    if (!file || !path) {
      return NextResponse.json({ error: 'File and path are required' }, { status: 400 });
    }

    const isKyc = bucket === 'kyc-docs' || (bucket === 'profile-images' && /^(worker|Partners)_/.test(path));
    if (isKyc) {
      const { user_id } = await requireRole(request, 'worker');
      const [folder, filename, ...rest] = path.split('/');
      if (![`worker_${user_id}`, `Partners_${user_id}`].includes(folder) ||
          rest.length || !/^[a-z0-9_-]+\.webp$/i.test(filename)) {
        return NextResponse.json({ error: 'Invalid KYC document path' }, { status: 403 });
      }
      // Keep older clients and the web app on the same storage key.
      path = `worker_${user_id}/${filename}`;
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = path.toLowerCase().endsWith('.webp') ? 'image/webp' : (file.type || 'image/webp');

    const { data: uploadData, error: uploadErr } = await supabaseAdmin.storage
      .from(bucket)
      .upload(path, buffer, {
        contentType,
        cacheControl: '3600',
        upsert: true
      });

    if (uploadErr) {
      console.error('[Upload API] Supabase storage upload error:', uploadErr);
      return NextResponse.json({ error: uploadErr.message }, { status: 500 });
    }

    if (isKyc) {
      return NextResponse.json({ success: true, path: uploadData.path, fileSize: buffer.length });
    }

    const { data: { publicUrl } } = supabaseAdmin.storage
      .from(bucket)
      .getPublicUrl(uploadData.path);

    return NextResponse.json({ success: true, publicUrl, path: uploadData.path });
  } catch (error: any) {
    console.error('[Upload API] Exception:', error);
    return NextResponse.json({ error: error?.message || 'Upload failed' }, { status: error?.status || 500 });
  }
}
