import { supabaseAdmin } from '@/lib/supabase-server';
import { dispatchBulkNotifications, dispatchNotification } from '@/lib/notification-dispatcher';
import { hour } from '@/lib/schedule';

export async function remindPartners(now: number) {
  const iso = (ms: number) => new Date(now + ms).toISOString();
  for (const travel of [false, true]) {
    const field = travel ? 'journey_reminder_at' : 'attendance_prompt_at';
    let query = supabaseAdmin.from('bookings').select('id,worker_id,scheduled_at')
      .eq('status', 'WORKER_ACCEPTED').is(field, null)
      .gt('scheduled_at', iso(travel ? 0 : hour / 2))
      .lte('scheduled_at', iso(travel ? hour / 2 : 2 * hour));
    if (!travel) query = query.is('attendance_confirmed_at', null);
    const { data, error } = await query.order('scheduled_at').limit(50);
    if (error) throw error;
    await Promise.all((data || []).map(async job => {
      const claim = await supabaseAdmin.from('bookings').update({ [field]: iso(0) })
        .eq('id', job.id).eq('worker_id', job.worker_id).eq('scheduled_at', job.scheduled_at)
        .eq('status', 'WORKER_ACCEPTED').is(field, null).select('id').maybeSingle();
      if (claim.error) throw claim.error;
      if (!claim.data) return;
      const time = new Date(job.scheduled_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
      const sent = await dispatchNotification({
        userId: job.worker_id, type: 'BOOKING_ACCEPTED',
        title: travel ? 'Time to leave' : 'Confirm your upcoming visit',
        body: travel ? `Your visit is at ${time}. Open the job to start your journey.`
          : `Open your ${time} job and confirm you can attend or request a replacement.`,
        data: { booking_id: job.id, role: 'worker' },
      });
      if (!sent) await supabaseAdmin.from('bookings').update({ [field]: null }).eq('id', job.id).eq(field, iso(0));
    }));
  }

  // A missing response may mean a push was delayed. Ask operations to verify availability.
  const pending = await supabaseAdmin.from('bookings').select('id,worker_id,scheduled_at')
    .eq('status', 'WORKER_ACCEPTED').is('attendance_alert_at', null).is('attendance_confirmed_at', null)
    .gt('scheduled_at', iso(0)).lte('scheduled_at', iso(hour)).order('scheduled_at').limit(50);
  if (pending.error) throw pending.error;
  if (!pending.data?.length) return;
  const admins = await supabaseAdmin.from('users').select('id').eq('role', 'admin').eq('is_active', true);
  if (admins.error) throw admins.error;
  if (!admins.data?.length) return;
  const userIds = admins.data.map(a => a.id);
  for (const job of pending.data) {
    const claim = await supabaseAdmin.from('bookings').update({ attendance_alert_at: iso(0) })
      .eq('id', job.id).eq('worker_id', job.worker_id).eq('scheduled_at', job.scheduled_at)
      .eq('status', 'WORKER_ACCEPTED').is('attendance_alert_at', null).is('attendance_confirmed_at', null)
      .select('id').maybeSingle();
    if (claim.error) throw claim.error;
    if (!claim.data) continue;
    const sent = await dispatchBulkNotifications({
      userIds, type: 'MANUAL_ASSIGNMENT_CREATED', title: 'Check Partner availability',
      body: `Visit #${job.id.slice(0, 8)} starts within an hour. Contact the Partner before reassigning.`,
      data: { booking_id: job.id, worker_id: job.worker_id },
    });
    if (!sent) await supabaseAdmin.from('bookings').update({ attendance_alert_at: null })
      .eq('id', job.id).eq('attendance_alert_at', iso(0));
  }
}
