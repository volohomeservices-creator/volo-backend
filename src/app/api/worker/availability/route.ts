import { z } from 'zod';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function GET(request: Request) {
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;

    let { data: availability, error } = await supabaseAdmin
      .from('Partners_availability')
      .select('*')
      .eq('Partners_id', PartnersId)
      .maybeSingle();

    if (error) throw error;

    // Auto-provision if missing
    if (!availability) {
      const { data: newAvail } = await supabaseAdmin
        .from('Partners_availability')
        .insert({ Partners_id: PartnersId })
        .select()
        .single();
      availability = newAvail || {};
    }

    return NextResponse.json({
      working_days: availability.working_days || [],
      start_time: availability.start_time || '09:00:00',
      end_time: availability.end_time || '18:00:00',
      vacation_mode: !!availability.vacation_mode,
      unavailable_dates: availability.unavailable_dates || []
    });
  } catch (error: any) {
    console.error('Error fetching Partners availability:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}

export async function PUT(request: Request) {
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;
    const { data: body, errorResponse } = await validateBody(request, z.any());
    if (errorResponse) return errorResponse;

    const {
      working_days,
      start_time,
      end_time,
      vacation_mode,
      unavailable_dates
    } = body;

    // 1. Update availability settings
    const { error: updateAvailErr } = await supabaseAdmin
      .from('Partners_availability')
      .upsert({
        Partners_id: PartnersId,
        working_days: working_days || [],
        start_time: start_time || '09:00:00',
        end_time: end_time || '18:00:00',
        vacation_mode: !!vacation_mode,
        unavailable_dates: unavailable_dates || [],
        updated_at: new Date().toISOString()
      });

    if (updateAvailErr) throw updateAvailErr;

    // 2. If vacation_mode is enabled, update status in Partnerss table to VACATION immediately
    if (vacation_mode) {
      await supabaseAdmin
        .from('Partnerss')
        .update({ status: 'VACATION' })
        .eq('id', PartnersId);
    } else {
      // Revert status to OFFLINE if it was VACATION and vacation mode is disabled
      const { data: Partners } = await supabaseAdmin
        .from('Partnerss')
        .select('status')
        .eq('id', PartnersId)
        .single();

      if (Partners?.status === 'VACATION') {
        await supabaseAdmin
          .from('Partnerss')
          .update({ status: 'OFFLINE' })
          .eq('id', PartnersId);
      }
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Error updating Partners availability:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}
