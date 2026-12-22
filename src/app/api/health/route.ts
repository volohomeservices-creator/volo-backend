import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-server';
import { getFirebaseAdminStatus } from '@/lib/firebase-admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  let dbStatus = 'CONNECTED';

  try {
    // Perform a lightweight probe query to check Supabase DB connection state
    const { error } = await supabaseAdmin.from('users').select('id').limit(1);
    if (error) {
      dbStatus = 'DEGRADED';
    }
  } catch {
    dbStatus = 'DISCONNECTED';
  }

  const firebaseStatus = getFirebaseAdminStatus();

  return NextResponse.json(
    {
      status: dbStatus === 'CONNECTED' ? 'UP' : 'DEGRADED',
      timestamp: new Date().toISOString(),
      database: {
        status: dbStatus,
      },
      firebaseAdmin: {
        initialized: Boolean(firebaseStatus?.initialized),
      },
    },
    {
      status: dbStatus === 'CONNECTED' ? 200 : 500,
    }
  );
}
