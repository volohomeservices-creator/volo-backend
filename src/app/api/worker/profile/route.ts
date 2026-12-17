import { PartnersProfileUpdateSchema } from '@/lib/schemas';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';
import { generatePartnersUniqueId } from '@/lib/partner-id';

// helper to calculate profile completion
function getCompletionPercentage(user: any, profile: any) {
  let completedFields = 0;
  const totalFields = 10;

  if (user?.full_name) completedFields++;
  if (user?.email) completedFields++;
  if (user?.avatar_url) completedFields++;
  if (profile?.address) completedFields++;
  if (profile?.city) completedFields++;
  if (profile?.state) completedFields++;
  if (profile?.skills && profile.skills.length > 0) completedFields++;
  if (profile?.experience !== undefined && profile?.experience !== null) completedFields++;
  if (profile?.languages && profile.languages.length > 0) completedFields++;
  if (profile?.bio) completedFields++;

  return Math.round((completedFields / totalFields) * 100);
}

export async function GET(request: Request) {
  const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;

    // Fetch user details
    const { data: user, error: userErr } = await supabaseAdmin
      .from('users')
      .select('full_name, phone, email, avatar_url')
      .eq('id', PartnersId)
      .single();

    if (userErr || !user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404, headers: cacheHeaders });
    }

    // Fetch Partnerss details (dob, Partners_id_code, kyc_status, rating, status, service_category_ids, selfie_url)
    const [PartnersRes, reviewsRes] = await Promise.all([
      supabaseAdmin
        .from('Partnerss')
        .select('dob, Partners_id_code, kyc_status, rating, status, service_category_ids, selfie_url')
        .eq('id', PartnersId)
        .single(),
      supabaseAdmin
        .from('reviews')
        .select('id', { count: 'exact', head: true })
        .eq('Partners_id', PartnersId)
    ]);

    const Partners = PartnersRes.data;
    const reviewsCount = reviewsRes.count ?? 0;

    // Fetch profile details
    let { data: profile } = await supabaseAdmin
      .from('Partners_profiles')
      .select('*')
      .eq('Partners_id', PartnersId)
      .maybeSingle();

    // Auto-provision if missing
    if (!profile) {
      const { data: newProfile } = await supabaseAdmin
        .from('Partners_profiles')
        .insert({ Partners_id: PartnersId, city: 'Hyderabad', state: 'Telangana' })
        .select()
        .single();
      profile = newProfile || {};
    }

    // Resolve service category names
    let categoryNames: string[] = [];
    if (Partners?.service_category_ids && Partners.service_category_ids.length > 0) {
      const { data: catRows } = await supabaseAdmin
        .from('service_categories')
        .select('name')
        .in('id', Partners.service_category_ids);
      categoryNames = (catRows || []).map((c: any) => c.name);
    }

    // Generate signed URL for selfie if present
    let selfieSignedUrl = null;
    if (Partners?.selfie_url) {
      const { data: signData } = await supabaseAdmin.storage
        .from('kyc-docs')
        .createSignedUrl(Partners.selfie_url, 3600);
      selfieSignedUrl = signData?.signedUrl || null;
    }

    return NextResponse.json({
      full_name: user.full_name,
      phone: user.phone,
      email: user.email,
      avatar_url: user.avatar_url,
      address: profile.address,
      city: profile.city,
      state: profile.state,
      skills: profile.skills || [],
      experience: profile.experience || 0,
      languages: profile.languages || [],
      bio: profile.bio || '',
      profileCompletion: getCompletionPercentage(user, profile),
      dob: Partners?.dob || '',
      Partners_id_code: Partners?.Partners_id_code || '',
      kyc_status: Partners?.kyc_status || 'PENDING',
      status: Partners?.status || 'OFFLINE',
      rating: Number(Partners?.rating ?? 5.0),
      reviews_count: reviewsCount,
      service_categories: categoryNames,
      service_category_ids: Partners?.service_category_ids || [],
      selfie_url: selfieSignedUrl || Partners?.selfie_url || null,
      photo_url: selfieSignedUrl || user.avatar_url || null
    }, { headers: cacheHeaders });
  } catch (error: any) {
    console.error('Error fetching Partners profile:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500, headers: cacheHeaders }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;
    const validation = await validateBody(request, PartnersProfileUpdateSchema);
    if (!validation.success) return validation.errorResponse;
    const body = validation.data;

    const {
      full_name,
      email,
      avatar_url,
      address,
      city,
      state,
      skills,
      experience,
      languages,
      bio,
      dob
    } = body;

    // 1. Update user fields
    const { error: userErr } = await supabaseAdmin
      .from('users')
      .update({
        full_name,
        email,
        ...(avatar_url !== undefined && { avatar_url }),
        updated_at: new Date().toISOString()
      })
      .eq('id', PartnersId);

    if (userErr) {
      if (userErr.code === '23505' || userErr.message?.includes('users_email_key')) {
        return NextResponse.json({ error: 'This email address is already registered to another account.' }, { status: 409 });
      }
      throw userErr;
    }

    // 2. Update Partners fields (dob, Partners_id_code)
    if (dob || full_name) {
      const updateData: any = {};
      if (dob) updateData.dob = dob;

      // Generate Partners_id_code if not already set (format: VT{Trade}{1001})
      const { data: currentPartners } = await supabaseAdmin
        .from('Partnerss')
        .select('Partners_id_code, service_category_ids')
        .eq('id', PartnersId)
        .single();

      if (!currentPartners?.Partners_id_code) {
        const { data: wp } = await supabaseAdmin
          .from('Partners_profiles')
          .select('skills')
          .eq('Partners_id', PartnersId)
          .maybeSingle();

        let categoryNames: string[] = [];
        if (currentPartners?.service_category_ids && currentPartners.service_category_ids.length > 0) {
          const { data: catRows } = await supabaseAdmin
            .from('service_categories')
            .select('name')
            .in('id', currentPartners.service_category_ids);
          categoryNames = (catRows || []).map((c: any) => c.name);
        }

        const candidateCode = await generatePartnersUniqueId(
          supabaseAdmin,
          wp?.skills || [],
          categoryNames
        );
        updateData.Partners_id_code = candidateCode;
      }

      if (Object.keys(updateData).length > 0) {
        const { error: PartnersErr } = await supabaseAdmin
          .from('Partnerss')
          .update(updateData)
          .eq('id', PartnersId);
        if (PartnersErr) throw PartnersErr;
      }
    }

    // 3. Update profile fields
    const targetCity = city || 'Bangalore';
    const targetState = state || 'Karnataka';

    const { error: profileErr } = await supabaseAdmin
      .from('Partners_profiles')
      .upsert({
        Partners_id: PartnersId,
        address,
        city: targetCity,
        state: targetState,
        skills: skills || [],
        experience: Number(experience || 0),
        languages: languages || [],
        bio,
        updated_at: new Date().toISOString()
      });

    if (profileErr) throw profileErr;

    // Geocode coordinates and update the Partnerss table
    try {
      const fullAddress = `${address || ''}, ${targetCity}, ${targetState}`;
      const geocodeResult = await geocodeAddress(fullAddress, targetCity, targetState);
      let resolvedLat: number | null = null;
      let resolvedLng: number | null = null;

      if (geocodeResult) {
        resolvedLat = geocodeResult.lat;
        resolvedLng = geocodeResult.lng;
      }

      if (resolvedLat !== null && resolvedLng !== null) {
        await supabaseAdmin
          .from('Partnerss')
          .update({
            current_lat: resolvedLat,
            current_lng: resolvedLng
          })
          .eq('id', PartnersId);
      }
    } catch (geoErr) {
      console.error('Error auto-geocoding address on profile patch:', geoErr);
    }

    // 4. Recalculate completion percentage
    const { data: user } = await supabaseAdmin.from('users').select('*').eq('id', PartnersId).single();
    const { data: profile } = await supabaseAdmin.from('Partners_profiles').select('*').eq('Partners_id', PartnersId).single();

    return NextResponse.json({
      success: true,
      profileCompletion: getCompletionPercentage(user, profile)
    });
  } catch (error: any) {
    console.error('Error updating Partners profile:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}

async function geocodeAddress(address: string, city?: string, state?: string): Promise<{ lat: number; lng: number } | null> {
  const queryNominatim = async (q: string) => {
    try {
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1`;
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'VoloHomeServices/1.0 (contact@volo.com)'
        }
      });
      if (!response.ok) return null;
      const data = await response.json();
      if (Array.isArray(data) && data.length > 0) {
        const lat = parseFloat(data[0].lat);
        const lon = parseFloat(data[0].lon);
        if (!isNaN(lat) && !isNaN(lon)) {
          return { lat, lng: lon };
        }
      }
    } catch (error) {
      console.error('Nominatim geocoding error:', error);
    }
    return null;
  };

  let coords = await queryNominatim(address);
  if (coords) return coords;

  if (city && state) {
    coords = await queryNominatim(`${city}, ${state}`);
    if (coords) return coords;
  }

  if (city) {
    coords = await queryNominatim(city);
    if (coords) return coords;
  }

  if (state) {
    coords = await queryNominatim(state);
    if (coords) return coords;
  }

  return null;
}

export async function DELETE(request: Request) {
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;

    // Fetch Partners details
    const { data: user } = await supabaseAdmin
      .from('users')
      .select('id, full_name, phone, role')
      .eq('id', PartnersId)
      .single();

    if (!user) {
      return NextResponse.json({ error: 'Partners not found' }, { status: 404 });
    }

    // Check if there is already a PENDING request
    const { data: existingReq } = await supabaseAdmin
      .from('account_deletion_requests')
      .select('id, status, created_at')
      .eq('user_id', PartnersId)
      .eq('status', 'PENDING')
      .maybeSingle();

    if (existingReq) {
      return NextResponse.json({
        success: true,
        pending: true,
        message: 'Your account deactivation request is already under review by the admin team. Your account will remain active until approved.'
      });
    }

    // Create deletion request with PENDING status
    const { data: newReq, error: insertErr } = await supabaseAdmin
      .from('account_deletion_requests')
      .insert({
        user_id: PartnersId,
        phone: user.phone,
        role: 'Partners',
        reason: 'Partners requested account deactivation via profile settings',
        requested_via: 'APP',
        status: 'PENDING'
      })
      .select('id')
      .single();

    if (insertErr) throw insertErr;

    // Alert all admins via notifications
    try {
      const { data: admins } = await supabaseAdmin
        .from('users')
        .select('id')
        .eq('role', 'admin');

      if (admins && admins.length > 0) {
        const notifInserts = admins.map((admin: any) => ({
          user_id: admin.id,
          type: 'ADMIN_BROADCAST',
          title: '⚠️ Partners Account Deactivation Request',
          body: `Partners/Partner ${user.full_name || user.phone} has requested account deactivation. Pending admin approval.`,
          data: { type: 'ACCOUNT_DELETION_REQUEST', requestId: newReq?.id, role: 'Partners' }
        }));
        await supabaseAdmin.from('notifications').insert(notifInserts);
      }
    } catch (notifErr) {
      console.warn('Failed to notify admins of Partners deactivation request:', notifErr);
    }

    // DO NOT deactivate the account here! Account remains active until admin approval.
    return NextResponse.json({
      success: true,
      pending: true,
      message: 'Your account deactivation request has been submitted to the admin team for review. Your account remains active until approved.'
    });
  } catch (error: any) {
    console.error('Error submitting Partners deactivation request:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}

