import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // Search by either Partners_id_code or UUID
    const { data: Partners, error: PartnersErr } = await supabaseAdmin
      .from('Partnerss')
      .select('*, users(*), Partners_profiles(*)')
      .or(`Partners_id_code.eq.${id},id.eq.${id}`)
      .single();

    if (PartnersErr || !Partners) {
      return NextResponse.json({ error: 'Partners not found' }, { status: 404 });
    }

    // Resolve service category names
    let categoryNames: string[] = [];
    if (Partners.service_category_ids && Partners.service_category_ids.length > 0) {
      const { data: categories } = await supabaseAdmin
        .from('service_categories')
        .select('name')
        .in('id', Partners.service_category_ids);
      if (categories) {
        categoryNames = categories.map((c: any) => c.name);
      }
    }

    // Generate a secure signed URL for the profile photo
    const { data: signData } = await supabaseAdmin.storage
      .from('profile-images')
      .createSignedUrl(`Partners_${Partners.id}/profile.webp`, 3600); // 1 hr expiry

    let photoUrl = signData?.signedUrl || null;
    if (!photoUrl) {
      const { data: selfieData } = await supabaseAdmin.storage
        .from('kyc-docs')
        .createSignedUrl(`Partners_${Partners.id}/selfie.webp`, 3600);
      photoUrl = selfieData?.signedUrl || null;
    }

    // Mask phone number for privacy
    const maskPhone = (phone: string | null) => {
      if (!phone) return 'N/A';
      // Typical format: +919133632095 or 9133632095
      if (phone.length <= 4) return '******';
      return `${phone.slice(0, 5)}*****${phone.slice(-3)}`;
    };

    return NextResponse.json({
      success: true,
      Partners: {
        id: Partners.id,
        full_name: Partners.users?.full_name || 'Service Professional',
        phone: maskPhone(Partners.users?.phone),
        rating: Partners.rating || 5.0,
        total_jobs: Partners.total_jobs || 0,
        Partners_id_code: Partners.Partners_id_code || Partners.id.slice(0, 8),
        skills: Partners.Partners_profiles?.skills || [],
        service_categories: categoryNames,
        photoUrl: photoUrl,
        created_at: Partners.created_at,
        kyc_status: Partners.kyc_status
      }
    });
  } catch (error: any) {
    console.error('Error fetching public Partners verification data:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
