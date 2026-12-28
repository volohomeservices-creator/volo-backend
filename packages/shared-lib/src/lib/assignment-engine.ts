import { dispatchAt, overlaps } from './schedule';
import { paymentFields, requireBookingPayment } from './booking-payment';
import { isInstantExpired } from './instant-expiry';
import 'server-only';
import { supabaseAdmin } from './supabase-server';
import { logAuditAction } from './audit';
import { dispatchNotification, dispatchBulkNotifications } from './notification-dispatcher';
import { AuditAction, BookingStatus, AssignmentQueueWorker } from '@/types';

const MAX_INITIAL_RADIUS_KM = 5;
const FINAL_RADIUS_KM = 7;

function alertRadiusKm(value: unknown): number {
  const km = Number(value);
  return Number.isFinite(km) && km > 0 ? Math.min(km, MAX_INITIAL_RADIUS_KM) : MAX_INITIAL_RADIUS_KM;
}

let cachedSystemAdminId: string | null = null;

async function getSystemAdminId(): Promise<string> {
  if (cachedSystemAdminId) return cachedSystemAdminId;
  
  if (process.env.SYSTEM_USER_ID) {
    cachedSystemAdminId = process.env.SYSTEM_USER_ID;
    return cachedSystemAdminId;
  }

  const { data } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('role', 'admin')
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (data && data.id) {
    cachedSystemAdminId = data.id;
    return cachedSystemAdminId as string;
  }

  return 'system-admin-fallback';
}

async function findAlertWorkers(
  bookingId: string,
  booking: { scheduled_at?: string | null; lat: number; lng: number; payment_mode: string },
  categoryId: string | null,
  skillTag: string | null,
  radiusKm: number,
  excluded = new Set<string>()
) {
  // 3. Find nearby eligible workers
  const { data: workers, error: rpcErr } = await supabaseAdmin.rpc(
    'find_nearby_eligible_workers',
    {
      p_lat: booking.lat,
      p_lng: booking.lng,
      p_radius_km: radiusKm,
      p_service_category_id: categoryId,
      p_booking_id: bookingId,
      p_payment_mode: booking.payment_mode,
      p_skill_tag: skillTag
    }
  );

  if (rpcErr) {
    console.error('[Assignment Engine] Error finding nearby workers:', rpcErr);
    throw rpcErr;
  }

  let typedWorkers = (workers || []) as AssignmentQueueWorker[];
  typedWorkers = typedWorkers.filter(w => w.distance_km <= radiusKm && !excluded.has(w.worker_id));

  // 4. Before falling back to MANUAL_ASSIGNMENT_REQUIRED, check for nearby ONLINE + KYC APPROVED
  //    Partners matching category & required skill whose Android GPS went stale while app was closed/idle.
  //    If found, automatically trigger the 2-minute broadcast offer to them FIRST instead of jumping straight to manual!
  if (typedWorkers.length === 0) {
    try {
      const { data: candidateWorkers } = await supabaseAdmin
        .from('workers')
        .select('id, service_category_ids, worker_live_locations(latitude, longitude, updated_at), worker_profiles(skills)')
        .eq('status', 'ONLINE')
        .eq('kyc_status', 'APPROVED');

      const reqSkill = typeof skillTag === 'string' ? skillTag.trim().toLowerCase() : '';
      const toRad = (d: number) => (d * Math.PI) / 180;
      const distKm = (lat1: number, lon1: number, lat2: number, lon2: number) => {
        const R = 6371;
        const a =
          Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
          Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };

      const staleMatches: AssignmentQueueWorker[] = [];
      const candidateIds = (candidateWorkers || []).map((w: any) => w.id).filter(Boolean);

      if (candidateIds.length > 0) {
        const [{ data: activeRows }, { data: rejectionRows }, { data: walletRows }] = await Promise.all([
          supabaseAdmin
            .from('bookings')
            .select('worker_id, scheduled_at')
            .in('worker_id', candidateIds)
            .in('status', ['WORKER_ASSIGNED', 'WORKER_ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS']),
          supabaseAdmin
            .from('worker_job_rejections')
            .select('worker_id')
            .eq('booking_id', bookingId)
            .in('worker_id', candidateIds),
          String(booking.payment_mode || '').toUpperCase() === 'COD'
            ? supabaseAdmin
                .from('worker_wallets')
                .select('worker_id, balance, minimum_balance')
                .in('worker_id', candidateIds)
            : Promise.resolve({ data: [] as any[] }),
        ]);

        const busyIds = new Set((activeRows || []).filter((r: any) => overlaps(booking.scheduled_at, r.scheduled_at)).map((r: any) => r.worker_id));
        const rejectedIds = new Set((rejectionRows || []).map((r: any) => r.worker_id));
        const walletMap = new Map<string, { balance: number; minimum_balance: number }>();
        for (const wl of walletRows || []) {
          walletMap.set(wl.worker_id, {
            balance: Number(wl.balance ?? 0),
            minimum_balance: Number(wl.minimum_balance ?? -500),
          });
        }
        const isCod = String(booking.payment_mode || '').toUpperCase() === 'COD';

        for (const w of candidateWorkers || []) {
          if (busyIds.has(w.id) || rejectedIds.has(w.id)) continue;
          if (isCod) {
            const wl = walletMap.get(w.id);
            if (!wl || wl.balance < Math.max(-500, wl.minimum_balance)) continue;
          }
          if (categoryId && (!Array.isArray(w.service_category_ids) || !w.service_category_ids.includes(categoryId))) {
            continue;
          }
          if (reqSkill) {
            const prof = Array.isArray((w as any).worker_profiles) ? (w as any).worker_profiles[0] : (w as any).worker_profiles;
            const skills: string[] = Array.isArray(prof?.skills) ? prof.skills : [];
            if (!skills.some((s) => String(s).trim().toLowerCase() === reqSkill)) continue;
          }
          const loc = Array.isArray((w as any).worker_live_locations) ? (w as any).worker_live_locations[0] : (w as any).worker_live_locations;
          if (!loc || loc.latitude == null || loc.longitude == null) continue;
          const d = distKm(Number(booking.lat), Number(booking.lng), Number(loc.latitude), Number(loc.longitude));
          if (d <= radiusKm && !excluded.has(w.id)) {
            staleMatches.push({ worker_id: w.id, distance_km: Number(d.toFixed(2)) });
          }
        }
      }

      if (staleMatches.length > 0) {
        staleMatches.sort((a, b) => a.distance_km - b.distance_km);
        typedWorkers = staleMatches;
        console.log(`[Assignment Engine] Auto-broadcasting booking ${bookingId} to ${staleMatches.length} nearby ONLINE Partner(s) with stale GPS before manual fallback.`);
      }
    } catch (wakeErr) {
      console.warn('[Assignment Engine] Stale-GPS auto-trigger check skipped:', wakeErr);
    }
  }

  return typedWorkers;
}

/**
 * Starts the assignment process for a given booking.
 * Excludes any rejectors, partitions eligible workers into groups,
 * and starts broadcasting to the first group.
 */
export async function startAssignment(bookingId: string): Promise<string> {
  console.log(`[Assignment Engine] Starting assignment for booking ${bookingId}`);

  // 1. Fetch booking by id
  const { data: booking, error: bookingErr } = await supabaseAdmin
    .from('bookings')
    .select(`
      id,
      status, booking_type, scheduled_at, created_at,
      lat,
      lng,
      payment_mode, customer_id, total_amount, ${paymentFields},
      service_item_id,
      service_items (
        category_id,
        skill_tag
      )
    `)
    .eq('id', bookingId)
    .single();

  if (bookingErr || !booking) {
    throw new Error(`Booking ${bookingId} not found`);
  }

  if (isInstantExpired(booking)) return 'EXPIRED';
  if (booking.status !== 'PENDING_ASSIGNMENT') {
    throw new Error(`Booking ${bookingId} is in status ${booking.status}, cannot start auto-assignment`);
  }

  requireBookingPayment(booking);
  const due = dispatchAt(booking.scheduled_at);
  if (due) {
    const { error } = await supabaseAdmin.from('assignment_queue').upsert({
      booking_id: bookingId, status: 'QUEUED', group_expires_at: due,
      group_workers: [], all_notified_workers: [], updated_at: new Date().toISOString(),
    }, { onConflict: 'booking_id' });
    if (error) throw error;
    return 'QUEUED';
  }
  const categoryId = (booking as any).service_items?.category_id || null;
  const skillTag = (booking as any).service_items?.skill_tag || null;

  // 2. Get search radius from platform_settings
  const { data: radiusData } = await supabaseAdmin
    .from('platform_settings')
    .select('value')
    .eq('key', 'search_radius_km')
    .single();
  const radiusKm = alertRadiusKm(radiusData?.value);

  let firstGroup = 1;
  let typedWorkers = await findAlertWorkers(bookingId, booking, categoryId, skillTag, radiusKm);
  if (!typedWorkers.length) {
    firstGroup = 2;
    typedWorkers = await findAlertWorkers(bookingId, booking, categoryId, skillTag, FINAL_RADIUS_KM);
  }

  // 4b. Only transition to MANUAL_ASSIGNMENT_REQUIRED when zero nearby eligible/online Partners exist
  if (typedWorkers.length === 0) {
    console.log(`[Assignment Engine] No eligible workers found for booking ${bookingId}`);
    
    await supabaseAdmin
      .from('bookings')
      .update({
        status: 'MANUAL_ASSIGNMENT_REQUIRED',
        updated_at: new Date().toISOString()
      })
      .eq('id', bookingId).eq('status', 'PENDING_ASSIGNMENT');

    // Notify admins
    const { data: admins } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('role', 'admin');

    if (admins && admins.length > 0) {
      const adminUserIds = admins.map(a => a.id);
      await dispatchBulkNotifications({
        userIds: adminUserIds,
        type: 'LOW_WALLET_BALANCE',
        title: 'Manual Assignment Required',
        body: `No eligible workers found nearby for booking ${bookingId}. Manual assignment is required.`,
        data: { booking_id: bookingId }
      });
    }

    await logAuditAction({
      admin_id: await getSystemAdminId(),
      action: AuditAction.ASSIGNMENT_MANUAL_REQUIRED,
      target_type: 'booking',
      target_id: bookingId,
      metadata: { booking_id: bookingId, reason: 'NO_WORKERS_FOUND' }
    });

    return 'NO_WORKERS';
  }

  // 5. Create groups from workers array - notify all nearby eligible workers at once
  const group1 = typedWorkers;

  // 6. Insert into assignment_queue
  const expiresAt = new Date(Date.now() + 120000).toISOString(); // 2m (120s)
  
  const { data: queue, error: queueErr } = await supabaseAdmin
    .from('assignment_queue')
    .upsert({
      booking_id: bookingId,
      current_group: firstGroup,
      group_workers: group1,
      all_notified_workers: group1.map(w => w.worker_id),
      status: 'BROADCASTING',
      attempts: 1,
      group_expires_at: expiresAt,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }, { onConflict: 'booking_id' })
    .select('id')
    .single();

  if (queueErr || !queue) {
    console.error('[Assignment Engine] Error inserting to queue:', queueErr);
    throw new Error('Failed to create assignment queue entry');
  }

  // 7. Broadcast to the first nonempty group
  await broadcastToGroup(bookingId, group1, expiresAt);

  // 8. Log Audit
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_STARTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: {
      booking_id: bookingId,
      queue_id: queue.id,
      workers_found_count: typedWorkers.length,
      group1_count: group1.length
    }
  });

  return queue.id;
}

/**
 * Sends notifications to a group of workers.
 */
export async function broadcastToGroup(
  bookingId: string,
  workers: AssignmentQueueWorker[],
  expiresAt = new Date(Date.now() + 120000).toISOString()
): Promise<void> {
  if (workers.length === 0) return;

  console.log(`[Assignment Engine] Broadcasting booking ${bookingId} to ${workers.length} workers`);

  const workerIds = workers.map(w => w.worker_id);

  let serviceName = 'Home Service';
  let timeLabel = 'Instant';
  let locality = '';
  let scheduledAt: string | null = null;
  try {
    const { data: bookingInfo } = await supabaseAdmin
      .from('bookings')
      .select('booking_type, scheduled_at, created_at, address_line, service_items(name)')
      .eq('id', bookingId)
      .maybeSingle();

    if (bookingInfo) {
      const svc = Array.isArray((bookingInfo as any).service_items)
        ? (bookingInfo as any).service_items[0]
        : (bookingInfo as any).service_items;
      if (svc?.name) serviceName = svc.name;
      scheduledAt = bookingInfo.scheduled_at || null;
      const refIso = scheduledAt || bookingInfo.created_at;
      const formattedTime = refIso
        ? new Date(refIso).toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: 'numeric',
            month: 'short',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          })
        : '';
      timeLabel =
        bookingInfo.booking_type === 'SCHEDULED' && scheduledAt
          ? `Scheduled: ${formattedTime}`
          : formattedTime
            ? `Instant (${formattedTime})`
            : 'Instant';
      locality = bookingInfo.address_line
        ? String(bookingInfo.address_line).split(',').slice(0, 2).join(',').trim()
        : '';
    }
  } catch (infoErr) {
    console.warn('[Assignment Engine] Failed to load booking info for notification:', infoErr);
  }

  const title = `New Job: ${serviceName}`;
  const body = [serviceName, timeLabel, locality].filter(Boolean).join(' • ');

  const success = await dispatchBulkNotifications({
    userIds: workerIds,
    type: 'BOOKING_REQUEST',
    title,
    body,
    data: {
      booking_id: bookingId,
      expires_at: expiresAt,
      role: 'worker',
      service_name: serviceName,
      booking_time: timeLabel,
      ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
      ...(locality ? { locality } : {}),
    }
  });

  if (!success) {
    console.error('[Assignment Engine] Failed to dispatch broadcast notifications');
  }

  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_BROADCAST,
    target_type: 'booking',
    target_id: bookingId,
    metadata: {
      booking_id: bookingId,
      worker_count: workers.length,
      worker_ids: workers.map(w => w.worker_id)
    }
  });
}

/**
 * Advances the queue to the next group, or marks it as failed if exhausted.
 */
export async function advanceAssignment(queueId: string): Promise<string> {
  console.log(`[Assignment Engine] Attempting to advance queue ${queueId}`);

  // 1. Call advance_assignment_queue RPC (SKIP LOCKED protection)
  const { data: lockResult, error: lockErr } = await supabaseAdmin.rpc(
    'advance_assignment_queue',
    { p_queue_id: queueId }
  );

  if (lockErr) {
    console.error('[Assignment Engine] Error calling advance RPC:', lockErr);
    return 'ERROR';
  }

  if (lockResult === 'SKIPPED') {
    console.log(`[Assignment Engine] Queue ${queueId} skipped: another process holds lock`);
    return 'SKIPPED';
  }

  if (lockResult === 'NOT_BROADCASTING') {
    console.log(`[Assignment Engine] Queue ${queueId} skipped: state is not BROADCASTING`);
    return 'NOT_BROADCASTING';
  }

  // 2. Fetch full queue record (status is now PROCESSING)
  const { data: queue, error: queueErr } = await supabaseAdmin
    .from('assignment_queue')
    .select('*')
    .eq('id', queueId)
    .single();

  if (queueErr || !queue) {
    console.error('[Assignment Engine] Failed to fetch queue after locking:', queueErr);
    return 'ERROR';
  }

  // 3. Verify linked booking is still PENDING_ASSIGNMENT
  const { data: booking, error: bookingErr } = await supabaseAdmin
    .from('bookings')
    .select('status, booking_type, scheduled_at, created_at, lat, lng, payment_mode, customer_id, total_amount, service_items(category_id, skill_tag),' + paymentFields)
    .eq('id', queue.booking_id)
    .single();

  if (bookingErr || !booking) {
    console.error('[Assignment Engine] Failed to fetch booking:', bookingErr);
    await supabaseAdmin
      .from('assignment_queue')
      .update({ status: 'FAILED', updated_at: new Date().toISOString() })
      .eq('id', queueId);
    return 'BOOKING_NOT_FOUND';
  }

  if (isInstantExpired(booking)) return 'EXPIRED';
  if (booking.status === 'MANUAL_ASSIGNMENT_REQUIRED') return 'MANUAL_REQUIRED';
  if (booking.status !== 'PENDING_ASSIGNMENT') {
    console.log(`[Assignment Engine] Booking ${queue.booking_id} status is ${booking.status}. Marking queue ASSIGNED.`);
    await supabaseAdmin
      .from('assignment_queue')
      .update({ status: 'ASSIGNED', assigned_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', queueId).eq('status', 'PROCESSING');
    return 'ALREADY_ASSIGNED';
  }

  requireBookingPayment(booking);
  // Only one expansion. Never repeat an offer to the same partner.
  if (queue.current_group === 1) {
    const checkGroupWorkers = await findAlertWorkers(
      queue.booking_id, booking, (booking as any).service_items?.category_id || null,
      (booking as any).service_items?.skill_tag || null, FINAL_RADIUS_KM,
      new Set<string>(queue.all_notified_workers || [])
    );

    if (checkGroupWorkers.length > 0) {
      const newAllNotified = [...(queue.all_notified_workers || []), ...checkGroupWorkers.map(w => w.worker_id)];
      const expiresAt = new Date(Date.now() + 120000).toISOString(); // 2m (120s)

      const { data: advanced } = await supabaseAdmin
        .from('assignment_queue')
        .update({
          current_group: 2,
          group_workers: checkGroupWorkers,
          all_notified_workers: newAllNotified,
          status: 'BROADCASTING',
          attempts: queue.attempts + 1,
          group_expires_at: expiresAt,
          updated_at: new Date().toISOString()
        })
        .eq('id', queueId).eq('status', 'PROCESSING').select('id').maybeSingle();
      if (!advanced) return 'NOT_BROADCASTING';

      await broadcastToGroup(queue.booking_id, checkGroupWorkers, expiresAt);
      return 'ADVANCED';
    }
  }

  // 5. The final round expired or no new partners were available
  console.log(`[Assignment Engine] All groups exhausted for booking ${queue.booking_id}. Reverting to manual assignment.`);

  await supabaseAdmin
    .from('assignment_queue')
    .update({
      status: 'FAILED',
      updated_at: new Date().toISOString()
    })
    .eq('id', queueId).eq('status', 'PROCESSING');

  await supabaseAdmin
    .from('bookings')
    .update({
      status: 'MANUAL_ASSIGNMENT_REQUIRED',
      updated_at: new Date().toISOString()
    })
    .eq('id', queue.booking_id).eq('status', 'PENDING_ASSIGNMENT');

  // Notify admins
  const { data: admins } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('role', 'admin');

  if (admins && admins.length > 0) {
    const adminUserIds = admins.map(a => a.id);
    await dispatchBulkNotifications({
      userIds: adminUserIds,
      type: 'LOW_WALLET_BALANCE',
      title: 'Manual Assignment Required',
      body: `Auto assignment failed for booking ${queue.booking_id}. Manual intervention is required.`,
      data: { booking_id: queue.booking_id }
    });
  }

  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_MANUAL_REQUIRED,
    target_type: 'booking',
    target_id: queue.booking_id,
    metadata: { booking_id: queue.booking_id }
  });

  return 'MANUAL_REQUIRED';
}

/**
 * Assigns booking to a worker and marks the queue entry as completed.
 */
export async function acceptBooking(
  bookingId: string,
  workerId: string,
  queueId: string
): Promise<boolean> {
  console.log(`[Assignment Engine] Worker ${workerId} accepting booking ${bookingId}`);

  // 1. Call auto_accept_booking RPC (FOR UPDATE row lock)
  const { data: accepted, error: acceptErr } = await supabaseAdmin.rpc(
    'auto_accept_booking',
    {
      p_booking_id: bookingId,
      p_worker_id: workerId
    }
  );

  if (acceptErr || !accepted) {
    console.log(`[Assignment Engine] Accept failed for booking ${bookingId} by worker ${workerId}:`, acceptErr?.message);
    return false;
  }

  // 2. Update assignment_queue
  await supabaseAdmin
    .from('assignment_queue')
    .update({
      status: 'ASSIGNED',
      assigned_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq('id', queueId);

  // 3. Mark job as taken for other notified workers to hide it
  const { data: queue } = await supabaseAdmin
    .from('assignment_queue')
    .select('all_notified_workers')
    .eq('id', queueId)
    .single();

  if (queue && queue.all_notified_workers) {
    const otherWorkers = queue.all_notified_workers.filter((id: string) => id !== workerId);
    if (otherWorkers.length > 0) {
      const rejections = otherWorkers.map((wId: string) => ({
        booking_id: bookingId,
        worker_id: wId,
        reason: 'JOB_TAKEN'
      }));
      
      await supabaseAdmin
        .from('worker_job_rejections')
        .upsert(rejections, { onConflict: 'booking_id,worker_id' });
    }
  }

  // 4. Audit Log
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_ACCEPTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: { booking_id: bookingId, worker_id: workerId }
  });

  return true;
}

/**
 * Records a worker's job rejection. If all workers in the current broadcast
 * group reject the job, advances the queue immediately.
 */
export async function rejectBooking(
  bookingId: string,
  workerId: string,
  reason?: string
): Promise<void> {
  console.log(`[Assignment Engine] Worker ${workerId} rejecting booking ${bookingId}`);

  // 1. Insert into rejections
  await supabaseAdmin
    .from('worker_job_rejections')
    .upsert({
      booking_id: bookingId,
      worker_id: workerId,
      reason: reason || null
    }, { onConflict: 'booking_id,worker_id' });

  // 1.5 Check if worker has rejected more than 5 requests (excluding JOB_TAKEN auto-rejections)
  const { count: explicitRejectionsCount } = await supabaseAdmin
    .from('worker_job_rejections')
    .select('*', { count: 'exact', head: true })
    .eq('worker_id', workerId)
    .neq('reason', 'JOB_TAKEN');

  if (explicitRejectionsCount !== null && explicitRejectionsCount > 5) {
    // Check if worker is currently actively on job
    const { data: worker } = await supabaseAdmin
      .from('workers')
      .select('status')
      .eq('id', workerId)
      .single();

    if (worker && worker.status !== 'ON_JOB') {
      console.log(`[Assignment Engine] Worker ${workerId} has explicitly rejected ${explicitRejectionsCount} orders. Automatically suspending account.`);
      
      // Suspend in users table
      await supabaseAdmin
        .from('users')
        .update({ is_suspended: true, updated_at: new Date().toISOString() })
        .eq('id', workerId);

      // Suspend in workers table
      await supabaseAdmin
        .from('workers')
        .update({ status: 'SUSPENDED', updated_at: new Date().toISOString() })
        .eq('id', workerId);

      // Notify worker
      await dispatchNotification({
        userId: workerId,
        type: 'LOW_WALLET_BALANCE',
        title: 'Account Suspended',
        body: 'Your account is suspended due to excessive booking rejections. Contact Super Admin to release.'
      }).catch(err => console.error('Failed to notify worker of suspension:', err));

      // Audit Log
      await logAuditAction({
        admin_id: await getSystemAdminId(),
        action: AuditAction.WORKER_SUSPENDED,
        target_type: 'worker',
        target_id: workerId,
        metadata: {
          worker_id: workerId,
          reason: 'AUTO_SUSPEND_EXCESSIVE_REJECTIONS',
          rejection_count: explicitRejectionsCount
        }
      });
    }
  }

  // 2. Fetch active BROADCASTING queue
  const { data: queue } = await supabaseAdmin
    .from('assignment_queue')
    .select('*')
    .eq('booking_id', bookingId)
    .eq('status', 'BROADCASTING')
    .single();

  if (queue) {
    // 3. Fetch count of rejections by current group workers
    const groupWorkerIds = (queue.group_workers || []).map((w: any) => w.worker_id);
    
    if (groupWorkerIds.length > 0) {
      const { count } = await supabaseAdmin
        .from('worker_job_rejections')
        .select('*', { count: 'exact', head: true })
        .eq('booking_id', bookingId)
        .in('worker_id', groupWorkerIds);

      // If everyone in this group rejected, advance immediately
      if (count === groupWorkerIds.length) {
        console.log(`[Assignment Engine] All workers in current group rejected booking ${bookingId}. Advancing queue immediately.`);
        advanceAssignment(queue.id).catch(err => {
          console.error('[Assignment Engine] Immediate advance failed:', err);
        });
      }
    }
  }

  // 4. Audit Log
  await logAuditAction({
    admin_id: await getSystemAdminId(),
    action: AuditAction.ASSIGNMENT_REJECTED,
    target_type: 'booking',
    target_id: bookingId,
    metadata: { booking_id: bookingId, worker_id: workerId, reason }
  });
}
