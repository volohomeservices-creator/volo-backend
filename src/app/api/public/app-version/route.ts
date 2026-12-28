import { NextResponse } from 'next/server';
import { supabaseAdmin as supabaseAdminOriginal } from '@/lib/supabase-server';

const supabaseAdmin: any = supabaseAdminOriginal;

const DEFAULT_CONFIG = {
  android: {
    platform: 'android',
    latestVersionCode: Number(process.env.ANDROID_LATEST_VERSION_CODE || 0) || 0,
    minVersionCode: Number(process.env.ANDROID_MIN_VERSION_CODE || 0) || 0,
    title: 'Update Available',
    message:
      'A new version of VOLO is available with important fixes and improvements. Please update from Google Play.',
    storeUrl:
      process.env.ANDROID_STORE_URL ||
      'https://play.google.com/store/apps/details?id=com.volohome.app',
  },
  ios: {
    platform: 'ios',
    latestVersionCode: Number(process.env.IOS_LATEST_VERSION_CODE || 0) || 0,
    minVersionCode: Number(process.env.IOS_MIN_VERSION_CODE || 0) || 0,
    title: 'Update Available',
    message:
      'A new version of VOLO is available with important fixes and improvements. Please update from the App Store.',
    storeUrl: process.env.IOS_STORE_URL || 'https://voloapp.in',
  },
};

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawPlatform = (searchParams.get('platform') || 'android').toLowerCase();
  const platform: 'android' | 'ios' = rawPlatform === 'ios' ? 'ios' : 'android';
  const fallback = DEFAULT_CONFIG[platform];

  try {
    const { data, error } = await supabaseAdmin
      .from('app_version_config')
      .select('platform, latest_version_code, min_version_code, title, message, store_url')
      .eq('platform', platform)
      .maybeSingle();

    if (error || !data) {
      return NextResponse.json(fallback, {
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    return NextResponse.json(
      {
        platform,
        latestVersionCode: Math.max(0, Number(data.latest_version_code) || 0),
        minVersionCode: Math.max(0, Number(data.min_version_code) || 0),
        title: data.title || fallback.title,
        message: data.message || fallback.message,
        storeUrl: data.store_url || fallback.storeUrl,
      },
      {
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  } catch {
    return NextResponse.json(fallback, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}
