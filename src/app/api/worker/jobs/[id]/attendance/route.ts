import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';
import { hour } from '@/lib/schedule';
import { dispatchNotification } from '@/lib/notification-dispatcher';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user_id: worker } = await requireRole(request, 'worker');
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (typeof body?.available !== 'boolean') {
      return NextResponse.json({ error: 'Choose your availability.' }, { status: 400 });
    }
    const now = Date.now();
    const { data: job, error } = await supabaseAdmin.from('bookings').select('customer_id,scheduled_at')
      .eq('id', id).eq('worker_id', worker).eq('status', 'WORKER_ACCEPTED')
      .gt('scheduled_at', new Date(now).toISOString()).maybeSingle();
    if (error) throw error;
    const conflict = () => NextResponse.json({ error: 'Appointment unavailable. Refresh your jobs.' }, { status: 409 });
    if (!job) return conflict();
    if (body.available) {
      if (Date.parse(job.scheduled_at) > now + 2 * hour) return conflict();
      const result = await supabaseAdmin.from('bookings').update({ attendance_confirmed_at: new Date(now).toISOString() })
        .eq('id', id).eq('worker_id', worker).eq('scheduled_at', job.scheduled_at)
        .eq('status', 'WORKER_ACCEPTED').select('id').maybeSingle();
      if (result.error) throw result.error;
      if (!result.data) return conflict();
    } else {
      const result = await supabaseAdmin.rpc('release_appointment', { bid: id, wid: worker });
      if (result.error) throw result.error;
      if (!result.data) return conflict();
      await dispatchNotification({
        userId: job.customer_id, type: 'BOOKING_CREATED', title: 'Finding another Partner',
        body: 'Your Partner is unavailable. Your appointment time is unchanged.',
        data: { booking_id: id },
      });
    }
    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: 'Unable to update appointment.' }, { status: error.status || 500 });
  }
}
