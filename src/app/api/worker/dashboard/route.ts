import { paymentFields, canDispatch } from '@/lib/booking-payment';
import { liveAssignmentFilter, isInstantExpired } from '@/lib/instant-expiry';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';
import { filterRealNotifications } from '@/lib/notification-dispatcher';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
    let session;
    try {
      session = await requireRole(request, 'worker');
    } catch (err: any) {
      if (err.status === 401) {
        return Response.json(
          { error: "Unauthorized" },
          { status: 401 }
        );
      }
      throw err;
    }
    const workerId = session.user_id;

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const [
      workerRes,
      walletRes,
      profileRes,
      allBookingsRes,
      notificationsRes,
      liveLocRes,
      rejectionsRes, broadcastingRes,
      { data: user },
      { data: activeJob }
    ] = await Promise.all([
      supabaseAdmin.from('workers').select('status, kyc_status, current_lat, current_lng, rating, worker_id_code').eq('id', workerId).single(),
      supabaseAdmin.from('worker_wallets').select('balance').eq('worker_id', workerId).maybeSingle(),
      supabaseAdmin.from('worker_profiles').select('address, city, state, skills, experience, languages, bio').eq('worker_id', workerId).maybeSingle(),
      supabaseAdmin.from('bookings').select('id, status, booking_type, scheduled_at, created_at, completed_at, total_amount, customer_id, payment_mode,' + paymentFields)
        .eq('worker_id', workerId),
      supabaseAdmin.from('notifications').select('id, user_id, title, body, created_at, is_read, data').eq('user_id', workerId).order('created_at', { ascending: false }).limit(50),
      supabaseAdmin.from('worker_live_locations').select('latitude, longitude').eq('worker_id', workerId).maybeSingle(),
      supabaseAdmin.from('worker_job_rejections').select('booking_id').eq('worker_id', workerId),
        supabaseAdmin.from('bookings').select(`
          id, status, total_amount, lat, lng, address_line, scheduled_at, created_at, customer_id, payment_mode, ${paymentFields},
          service_items(name),
          customer:users!bookings_customer_id_fkey(full_name),
          assignment_queue!inner(status, group_workers, group_expires_at)
        `)
        .eq('status', 'PENDING_ASSIGNMENT')
          .or(liveAssignmentFilter())
        .eq('assignment_queue.status', 'BROADCASTING')
        .gt('assignment_queue.group_expires_at', new Date().toISOString()),
      supabaseAdmin.from('users').select('full_name, email, phone, avatar_url').eq('id', workerId).single(),
      supabaseAdmin
        .from('bookings')
        .select(`
          id, status, address_line, lat, lng, scheduled_at, payment_mode, customer_id, total_amount, ${paymentFields},
          service_items(name),
          customer:users!bookings_customer_id_fkey(full_name, phone)
        `)
        .eq('worker_id', workerId)
        .in('status', ['WORKER_ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'])
        .or(`status.neq.WORKER_ACCEPTED,scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()}`)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle()
    ]);

    if (workerRes.error || !workerRes.data) {
      return NextResponse.json({ error: 'Worker not found' }, { status: 404, headers: cacheHeaders });
    }

    const worker = workerRes.data;

    // Auto-heal/sync kyc_status if worker_kyc was approved
    if (worker.kyc_status !== 'APPROVED') {
      const { data: kycRow } = await supabaseAdmin
        .from('worker_kyc')
        .select('overall_status')
        .eq('worker_id', workerId)
        .maybeSingle();

      if (kycRow?.overall_status === 'APPROVED') {
        await supabaseAdmin
          .from('workers')
          .update({ kyc_status: 'APPROVED' })
          .eq('id', workerId);
        worker.kyc_status = 'APPROVED';
      }
    }
    const profile = (profileRes.data || {}) as any;
    const bookings = (allBookingsRes.data || []).filter(b => b.status === 'CANCELLED' || canDispatch(b));
    const totalBookingsCount = bookings.length;
    const completedJobsCount = bookings.filter(b => b.status === 'COMPLETED').length;
    const cancelledJobsCount = bookings.filter(b => b.status === 'CANCELLED' || b.status === 'REJECTED').length;
    const inProgressJobsCount = bookings.filter(b => ['IN_PROGRESS', 'ON_THE_WAY', 'ARRIVED'].includes(b.status) || (b.status === 'WORKER_ACCEPTED' && (!b.scheduled_at || Date.parse(b.scheduled_at) <= Date.now()))).length;
    const notificationsRaw = notificationsRes.data || [];
    const filteredNotifications = await filterRealNotifications(notificationsRaw, workerId);
    const notifications = filteredNotifications.slice(0, 25);

    // Calculate profile completion percentage
    let completedFields = 0;
    const totalFields = 10;

    if (user?.full_name) completedFields++;
    if (user?.email) completedFields++;
    if (user?.avatar_url) completedFields++;
    if (profile.address) completedFields++;
    if (profile.city) completedFields++;
    if (profile.state) completedFields++;
    if (profile.skills && profile.skills.length > 0) completedFields++;
    if (profile.experience !== undefined && profile.experience !== null) completedFields++;
    if (profile.languages && profile.languages.length > 0) completedFields++;
    if (profile.bio) completedFields++;

    const profileCompletion = Math.round((completedFields / totalFields) * 100);

    // Filter today's, completed, pending, upcoming jobs
    const today = new Date().toISOString().split('T')[0];
    
    const todayJobs = bookings.filter(b => b.created_at?.startsWith(today) || b.scheduled_at?.startsWith(today));
    const pendingJobs = bookings.filter(b => !isInstantExpired(b) && (b.status === 'PENDING_ASSIGNMENT' || b.status === 'WORKER_ASSIGNED'));
    const upcomingJobs = bookings.filter(b => b.status === 'WORKER_ACCEPTED' && b.scheduled_at && new Date(b.scheduled_at) > new Date());

    // Calculate worker payout share stats for dashboard
    const completedTodayBookings = bookings.filter(b => b.status === 'COMPLETED' && (b.completed_at?.startsWith(today) || b.created_at?.startsWith(today)));
    const completed_today = completedTodayBookings.length;
    const today_earnings = completedTodayBookings.reduce((sum, b) => sum + (Number(b.total_amount || 0) * 0.85), 0);

    const formattedActiveJob = activeJob && canDispatch(activeJob) ? {
      id: activeJob.id,
      status: activeJob.status,
      address_line: activeJob.address_line,
      lat: activeJob.lat,
      lng: activeJob.lng,
      scheduled_at: activeJob.scheduled_at,
      service_name: (activeJob.service_items as any)?.name || 'Home Service',
      customer_name: (activeJob.customer as any)?.full_name || 'Customer',
      customer_phone: (activeJob.customer as any)?.phone || '',
    } : null;

    const liveLoc = liveLocRes.data;
    const current_lat = liveLoc ? Number(liveLoc.latitude) : worker.current_lat;
    const current_lng = liveLoc ? Number(liveLoc.longitude) : worker.current_lng;

    const rejectedBookingIds = new Set((rejectionsRes.data || []).map(r => r.booking_id));

    const nowMs = Date.now();
    const eligibleBroadcastBookings = (broadcastingRes.data || []).filter((b: any) => {
      if (!canDispatch(b) || rejectedBookingIds.has(b.id)) return false;

      const groupExpires = b.assignment_queue?.group_expires_at ? new Date(b.assignment_queue.group_expires_at).getTime() : 0;
      if (groupExpires && groupExpires <= nowMs) {
        return false;
      }
      if (!groupExpires && (nowMs - new Date(b.created_at).getTime() > 120000)) {
        return false;
      }

      const groupWorkers = b.assignment_queue?.group_workers || [];
      const isInGroup = groupWorkers.some((gw: any) => gw.worker_id === workerId);
      return isInGroup;
    });

    const calculateDistance = (lat1: number, lon1: number, lat2: number, lon2: number) => {
      const R = 6371; // km
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a = 
        Math.sin(dLat/2) * Math.sin(dLat/2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
        Math.sin(dLon/2) * Math.sin(dLon/2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
      return R * c;
    };

    const broadcastJobs = eligibleBroadcastBookings.map((b: any) => {
      let distance = 0.0;
      if (current_lat !== null && current_lng !== null && b.lat !== null && b.lng !== null) {
        distance = Number(calculateDistance(current_lat, current_lng, b.lat, b.lng).toFixed(1));
      }
      return {
        id: b.id,
        service_name: b.service_items?.name || 'Home Service',
        customer_first_name: b.customer?.full_name ? b.customer.full_name.split(' ')[0] : 'Client',
        locality: b.address_line ? b.address_line.split(',')[0] : 'Nearby',
        distance_km: distance,
        scheduled_at: b.scheduled_at || b.created_at,
        estimated_earnings: Number((b.total_amount * 0.85).toFixed(2)),
        status: b.status,
        expiresAt: b.assignment_queue?.group_expires_at || new Date(new Date(b.created_at).getTime() + 120000).toISOString()
      };
    })
    .sort((a, b) => a.distance_km - b.distance_km);

    return NextResponse.json({
      profileCompletion,
      currentStatus: worker.status,
      kycStatus: worker.kyc_status,
      current_lat,
      current_lng,
      totalBookingsCount,
      todayJobsCount: todayJobs.length,
      completedJobsCount,
      cancelledJobsCount,
      inProgressJobsCount,
      upcomingJobs: upcomingJobs.slice(0, 5),
      commissionWalletBalance: Number(walletRes.data?.balance || 0),
      walletBalance: Number(walletRes.data?.balance || 0),
      recentNotifications: notifications,
      activeJob: formattedActiveJob,
      broadcastJobs,
      user: {
        id: workerId,
        full_name: user?.full_name || '',
        avatar_url: user?.avatar_url || null,
        email: user?.email || '',
        phone: user?.phone || '',
      },
      worker: {
        id: workerId,
        worker_id_code: worker.worker_id_code,
        phone: user?.phone,
        skills: profile.skills || [],
        full_name: user?.full_name || '',
        rating: Number(worker.rating ?? 5.0),
      },
      stats: {
        today_earnings: Math.round(today_earnings),
        completed_today,
        rating: Number(worker.rating ?? 5.0),
        total_bookings: totalBookingsCount,
        completed_jobs: completedJobsCount,
        cancelled_jobs: cancelledJobsCount
      }
    }, { headers: cacheHeaders });
  } catch (error: any) {
    console.error('Error fetching worker dashboard stats:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500, headers: { 'Cache-Control': 'no-store, max-age=0, must-revalidate' } }
    );
  }
}
