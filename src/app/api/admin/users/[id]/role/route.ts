import { authErrorResponse } from '@/app/api/_shared/auth-error';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin as supabaseAdminOriginal } from '@/lib/supabase-server';

const supabaseAdmin: any = supabaseAdminOriginal;

const ACTIVE_BOOKING_STATUSES = [
  'PENDING',
  'PENDING_ASSIGNMENT',
  'WORKER_ASSIGNED',
  'WORKER_ACCEPTED',
  'ON_THE_WAY',
  'ARRIVED',
  'IN_PROGRESS',
];

/**
 * PATCH /api/admin/users/[id]/role
 * Super-Admin-only role switch between 'customer' and 'worker' (Partner).
 * Safely preserves historical records, blocks active jobs, and invalidates old sessions.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireRole(request, 'admin');
    const { id: targetUserId } = await context.params;

    const { data: caller, error: callerErr } = await supabaseAdmin
      .from('users')
      .select('admin_role')
      .eq('id', session.user_id)
      .single();

    if (callerErr || caller?.admin_role !== 'super_admin') {
      return NextResponse.json(
        { error: 'Only Super Admin can switch user roles.' },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const nextRole = typeof body?.role === 'string' ? body.role.trim().toLowerCase() : '';
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 300) : '';

    if (nextRole !== 'customer' && nextRole !== 'worker') {
      return NextResponse.json(
        { error: 'Role must be either "customer" or "worker".' },
        { status: 400 }
      );
    }

    const { data: targetUser, error: userErr } = await supabaseAdmin
      .from('users')
      .select('id, role, phone, full_name, is_active')
      .eq('id', targetUserId)
      .maybeSingle();

    if (userErr || !targetUser) {
      return NextResponse.json({ error: 'User not found.' }, { status: 404 });
    }

    if (targetUser.role === 'admin') {
      return NextResponse.json(
        { error: 'Admin accounts cannot be switched to customer or partner.' },
        { status: 400 }
      );
    }

    if (targetUser.role === nextRole) {
      return NextResponse.json({
        success: true,
        role: nextRole,
        message: `User is already a ${nextRole === 'worker' ? 'Partner' : 'Customer'}.`,
      });
    }

    // Block switching if the user has active/in-flight bookings in either role.
    const { count: activeCount, error: activeErr } = await supabaseAdmin
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .or(`customer_id.eq.${targetUserId},worker_id.eq.${targetUserId}`)
      .in('status', ACTIVE_BOOKING_STATUSES);

    if (activeErr) throw activeErr;
    if ((activeCount || 0) > 0) {
      return NextResponse.json(
        {
          error: `Cannot switch role while user has ${activeCount} active booking(s). Complete or cancel them first.`,
        },
        { status: 409 }
      );
    }

    const nowIso = new Date().toISOString();

    if (nextRole === 'worker') {
      // Ensure a matching workers profile exists (starts OFFLINE until KYC/approval).
      const { data: existingWorker } = await supabaseAdmin
        .from('workers')
        .select('id')
        .eq('id', targetUserId)
        .maybeSingle();

      if (!existingWorker) {
        const { error: insertWorkerErr } = await supabaseAdmin
          .from('workers')
          .insert({
            id: targetUserId,
            status: 'OFFLINE',
            is_available: false,
            kyc_status: 'PENDING',
            updated_at: nowIso,
          });
        if (insertWorkerErr) throw insertWorkerErr;
      } else {
        await supabaseAdmin
          .from('workers')
          .update({ status: 'OFFLINE', is_available: false, updated_at: nowIso })
          .eq('id', targetUserId);
      }
    } else {
      // Switching worker -> customer: keep historical worker/KYC records, just take them offline.
      await supabaseAdmin
        .from('workers')
        .update({ status: 'OFFLINE', is_available: false, updated_at: nowIso })
        .eq('id', targetUserId);
    }

    const { error: updateUserErr } = await supabaseAdmin
      .from('users')
      .update({
        role: nextRole,
        updated_at: nowIso,
      })
      .eq('id', targetUserId);

    if (updateUserErr) throw updateUserErr;

    // Force fresh login so the mobile app loads the new role home screen cleanly.
    try {
      await supabaseAdmin.from('sessions').delete().eq('user_id', targetUserId);
    } catch {
      // Ignore if sessions table isn't present in this environment.
    }

    // Best-effort audit trail.
    try {
      await supabaseAdmin.from('audit_logs').insert({
        admin_id: session.user_id,
        action: 'SWITCH_USER_ROLE',
        entity_type: 'user',
        entity_id: targetUserId,
        details: {
          previous_role: targetUser.role,
          new_role: nextRole,
          phone: targetUser.phone,
          reason: reason || 'Super Admin switched role',
        },
        created_at: nowIso,
      });
    } catch {
      // Non-fatal if audit_logs schema differs.
    }

    return NextResponse.json({
      success: true,
      userId: targetUserId,
      previousRole: targetUser.role,
      role: nextRole,
      message: `Switched ${targetUser.phone || 'user'} to ${
        nextRole === 'worker' ? 'Partner' : 'Customer'
      }. They should log in again.`,
    });
  } catch (err: any) {
    const authResponse = authErrorResponse(err);
    if (authResponse) return authResponse;
    console.error('Switch user role error:', err?.message || err);
    return NextResponse.json(
      { error: err?.message || 'Failed to switch user role.' },
      { status: 500 }
    );
  }
}
