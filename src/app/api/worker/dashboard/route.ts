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
      session = await requireRole(request, 'Partners');
    } catch (err: any) {
      if (err.status === 401) {
        return Response.json(
          { error: "Unauthorized" },
          { status: 401 }
        );
      }
      throw err;
    }
    const PartnersId = session.user_id;

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const [
      PartnersRes,
      walletRes,
      profileRes,
      allBookingsRes,
      notificationsRes,
      liveLocRes
    ] = await Promise.all([
      supabaseAdmin.from('Partnerss').select('status, kyc_status, current_lat, current_lng, rating, Partners_id_code, service_category_ids, selfie_url').eq('id', PartnersId).single(),
      supabaseAdmin.from('Partners_wallets').select('balance').eq('Partners_id', PartnersId).maybeSingle(),
      supabaseAdmin.from('Partners_profiles').select('address, city, state, skills, experience, languages, bio').eq('Partners_id', PartnersId).maybeSingle(),
      supabaseAdmin.from('bookings').select('id, status, scheduled_at, created_at, completed_at, total_amount')
        .eq('Partners_id', PartnersId),
      supabaseAdmin.from('notifications').select('id, user_id, title, body, created_at, is_read, data').eq('user_id', PartnersId).order('created_at', { ascending: false }).limit(50),
      supabaseAdmin.from('Partners_live_locations').select('latitude, longitude').eq('Partners_id', PartnersId).maybeSingle()
    ]);

    if (PartnersRes.error || !PartnersRes.data) {
      return NextResponse.json({ error: 'Partners not found' }, { status: 404, headers: cacheHeaders });
    }

    // Fetch active broadcasting dispatches (optimized select fields)
    const [rejectionsRes, broadcastingRes] = await Promise.all([
      supabaseAdmin.from('Partners_job_rejections').select('booking_id').eq('Partners_id', PartnersId),
      supabaseAdmin.from('bookings').select(`
        id, status, total_amount, lat, lng, address_line, scheduled_at, created_at,
        service_items(name),
        customer:users!bookings_customer_id_fkey(full_name),
        assignment_queue!inner(status, group_Partnerss, group_expires_at)
      `)
        .eq('status', 'PENDING_ASSIGNMENT')
        .eq('assignment_queue.status', 'BROADCASTING')
        .gt('assignment_queue.group_expires_at', new Date().toISOString())
    ]);

    const Partners = PartnersRes.data;

    // Auto-heal/sync kyc_status if Partners_kyc was approved
    if (Partners.kyc_status !== 'APPROVED') {
      const { data: kycRow } = await supabaseAdmin
        .from('Partners_kyc')
        .select('overall_status')
        .eq('Partners_id', PartnersId)
        .maybeSingle();

      if (kycRow?.overall_status === 'APPROVED') {
        await supabaseAdmin
          .from('Partnerss')
          .update({ kyc_status: 'APPROVED' })
          .eq('id', PartnersId);
        Partners.kyc_status = 'APPROVED';
      }
    }
    const profile = (profileRes.data || {}) as any;
    const bookings = allBookingsRes.data || [];
    const totalBookingsCount = bookings.length;
    const completedJobsCount = bookings.filter(b => b.status === 'COMPLETED').length;
    const cancelledJobsCount = bookings.filter(b => b.status === 'CANCELLED' || b.status === 'REJECTED').length;
    const inProgressJobsCount = bookings.filter(b => ['IN_PROGRESS', 'ON_THE_WAY', 'ARRIVED', 'Partners_ACCEPTED'].includes(b.status)).length;
    const notificationsRaw = notificationsRes.data || [];
    const filteredNotifications = await filterRealNotifications(notificationsRaw, PartnersId);
    const notifications = filteredNotifications.slice(0, 25);

    // Fetch user details for profile completion
    const { data: user } = await supabaseAdmin.from('users').select('full_name, email, phone, avatar_url').eq('id', PartnersId).single();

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
    const pendingJobs = bookings.filter(b => b.status === 'PENDING_ASSIGNMENT' || b.status === 'Partners_ASSIGNED');
    const upcomingJobs = bookings.filter(b => b.status === 'Partners_ACCEPTED' && b.scheduled_at && new Date(b.scheduled_at) > new Date());

    // Calculate Partners payout share stats for dashboard
    const completedTodayBookings = bookings.filter(b => b.status === 'COMPLETED' && (b.completed_at?.startsWith(today) || b.created_at?.startsWith(today)));
    const completed_today = completedTodayBookings.length;
    const today_earnings = completedTodayBookings.reduce((sum, b) => sum + (Number(b.total_amount || 0) * 0.85), 0);

    // Fetch active job (Partners_ACCEPTED, ON_THE_WAY, ARRIVED, IN_PROGRESS)
    const { data: activeJob } = await supabaseAdmin
      .from('bookings')
      .select(`
        id, status, address_line, lat, lng, scheduled_at,
        service_items(name),
        customer:users!bookings_customer_id_fkey(full_name, phone)
      `)
      .eq('Partners_id', PartnersId)
      .in('status', ['Partners_ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'IN_PROGRESS'])
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const formattedActiveJob = activeJob ? {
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
    const current_lat = liveLoc ? Number(liveLoc.latitude) : Partners.current_lat;
    const current_lng = liveLoc ? Number(liveLoc.longitude) : Partners.current_lng;

    const rejectedBookingIds = new Set((rejectionsRes.data || []).map(r => r.booking_id));

    const nowMs = Date.now();
    const eligibleBroadcastBookings = (broadcastingRes.data || []).filter((b: any) => {
      if (rejectedBookingIds.has(b.id)) return false;

      const groupExpires = b.assignment_queue?.group_expires_at ? new Date(b.assignment_queue.group_expires_at).getTime() : 0;
      if (groupExpires && groupExpires <= nowMs) {
        return false;
      }
      if (!groupExpires && (nowMs - new Date(b.created_at).getTime() > 120000)) {
        return false;
      }

      const groupPartnerss = b.assignment_queue?.group_Partnerss || [];
      const isInGroup = groupPartnerss.some((gw: any) => gw.Partners_id === PartnersId);
      return isInGroup;
    });

    const calculateDistance = (lat1: number, lon1: number, lat2: number, lon2: number) => {
      const R = 6371; // km
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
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
      currentStatus: Partners.status,
      kycStatus: Partners.kyc_status,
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
        id: PartnersId,
        full_name: user?.full_name || '',
        avatar_url: user?.avatar_url || null,
        email: user?.email || '',
        phone: user?.phone || '',
      },
      Partners: {
        id: PartnersId,
        full_name: user?.full_name || '',
        phone: user?.phone || '',
        rating: Number(Partners.rating ?? 5.0),
        Partners_id_code: Partners.Partners_id_code || null,
        service_category_ids: Partners.service_category_ids || [],
        selfie_url: Partners.selfie_url || null,
        skills: profileRes.data?.skills || []
      },
      Partners_id_code: Partners.Partners_id_code || null,
      stats: {
        today_earnings: Math.round(today_earnings),
        completed_today,
        rating: Number(Partners.rating ?? 5.0),
        total_bookings: totalBookingsCount,
        completed_jobs: completedJobsCount,
        cancelled_jobs: cancelledJobsCount
      }
    }, { headers: cacheHeaders });
  } catch (error: any) {
    console.error('Error fetching Partners dashboard stats:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500, headers: { 'Cache-Control': 'no-store, max-age=0, must-revalidate' } }
    );
  }
}
