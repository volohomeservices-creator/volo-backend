import { z } from 'zod';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function GET(request: Request) {
  try {
    let userId: string | null = null;
    let userRole = 'customer';
    try {
      const session = await requireSession(request);
      userId = session.user_id;
      userRole = session.role || 'customer';
    } catch {
      // Allow browsing public customer offers before login
    }

    const { searchParams } = new URL(request.url);
    const orderAmt = Math.max(0, Number(searchParams.get('order_amount') || 0));
    const now = new Date();

    const { data: promos, error } = await supabaseAdmin
      .from('promo_codes')
      .select('id, code, description, discount_type, discount_value, min_order_amount, max_discount_amount, max_uses, used_count, applicable_role, valid_from, expires_at')
      .eq('active', true)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    let usedIds = new Set<string>();
    if (userId) {
      const { data: usages } = await supabaseAdmin
        .from('promo_code_usages')
        .select('promo_code_id')
        .eq('user_id', userId);
      usedIds = new Set((usages || []).map((u: any) => u.promo_code_id));
    }

    const offers = (promos || [])
      .filter((p: any) => {
        if (p.valid_from && new Date(p.valid_from) > now) return false;
        if (p.expires_at && new Date(p.expires_at) < now) return false;
        if (p.max_uses !== null && Number(p.used_count || 0) >= Number(p.max_uses)) return false;
        if (p.applicable_role && p.applicable_role !== 'all' && p.applicable_role !== userRole) return false;
        if (usedIds.has(p.id)) return false;
        return true;
      })
      .map((p: any) => {
        const minOrder = Number(p.min_order_amount || 0);
        const isEligible = orderAmt >= minOrder;
        const baseForCalc = isEligible ? orderAmt : minOrder;
        let estimatedDiscount = 0;
        if (p.discount_type === 'FLAT') {
          estimatedDiscount = baseForCalc > 0 ? Math.min(Number(p.discount_value), baseForCalc) : Number(p.discount_value);
        } else {
          estimatedDiscount = (baseForCalc * Number(p.discount_value)) / 100;
          if (p.max_discount_amount) {
            estimatedDiscount = Math.min(estimatedDiscount, Number(p.max_discount_amount));
          }
        }
        return {
          id: p.id,
          code: p.code,
          description: p.description || '',
          discount_type: p.discount_type,
          discount_value: Number(p.discount_value),
          min_order_amount: minOrder,
          max_discount_amount: p.max_discount_amount ? Number(p.max_discount_amount) : null,
          expires_at: p.expires_at || null,
          estimated_discount: Math.round(estimatedDiscount * 100) / 100,
          is_eligible: isEligible,
          amount_needed: isEligible ? 0 : Math.max(0, Math.round((minOrder - orderAmt) * 100) / 100),
        };
      })
      .sort((a: any, b: any) => {
        if (a.is_eligible !== b.is_eligible) return a.is_eligible ? -1 : 1;
        if (a.is_eligible) return b.estimated_discount - a.estimated_discount;
        return a.min_order_amount - b.min_order_amount;
      });

    return NextResponse.json({ offers });
  } catch (error: any) {
    return NextResponse.json({ error: error.message || 'Failed to load offers' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireSession(request);
    const { data: { code, order_amount }, errorResponse } = await validateBody(request, z.any());
    if (errorResponse) return errorResponse;

    if (!code) {
      return NextResponse.json({ error: 'Promo code is required' }, { status: 400 });
    }

    // 1. Find the promo code
    const { data: promo, error: fetchErr } = await supabaseAdmin
      .from('promo_codes')
      .select('*')
      .eq('code', code.trim().toUpperCase())
      .eq('active', true)
      .single();

    if (fetchErr || !promo) {
      return NextResponse.json({ error: 'Invalid or expired promo code', valid: false }, { status: 404 });
    }

    // 2. Check expiry
    if (promo.expires_at && new Date(promo.expires_at) < new Date()) {
      return NextResponse.json({ error: 'This promo code has expired', valid: false }, { status: 400 });
    }

    // 3. Check valid_from
    if (promo.valid_from && new Date(promo.valid_from) > new Date()) {
      return NextResponse.json({ error: 'This promo code is not active yet', valid: false }, { status: 400 });
    }

    // 4. Check max_uses
    if (promo.max_uses !== null && promo.used_count >= promo.max_uses) {
      return NextResponse.json({ error: 'This promo code has reached its usage limit', valid: false }, { status: 400 });
    }

    // 5. Check applicable role
    if (promo.applicable_role !== 'all' && promo.applicable_role !== session.role) {
      return NextResponse.json({ error: 'This promo code is not applicable for your account type', valid: false }, { status: 400 });
    }

    // 6. Check if user already used this code
    const { data: existingUsage } = await supabaseAdmin
      .from('promo_code_usages')
      .select('id')
      .eq('promo_code_id', promo.id)
      .eq('user_id', session.user_id)
      .single();

    if (existingUsage) {
      return NextResponse.json({ error: 'You have already used this promo code', valid: false }, { status: 400 });
    }

    // 7. Check min order amount
    const orderAmt = Number(order_amount || 0);
    if (promo.min_order_amount && orderAmt < Number(promo.min_order_amount)) {
      return NextResponse.json({
        error: `Minimum order amount of ₹${promo.min_order_amount} required for this code`,
        valid: false,
      }, { status: 400 });
    }

    // 8. Calculate discount
    let discountAmount = 0;
    if (promo.discount_type === 'FLAT') {
      discountAmount = Math.min(Number(promo.discount_value), orderAmt);
    } else {
      // PERCENT
      discountAmount = (orderAmt * Number(promo.discount_value)) / 100;
      if (promo.max_discount_amount) {
        discountAmount = Math.min(discountAmount, Number(promo.max_discount_amount));
      }
    }

    return NextResponse.json({
      valid: true,
      promo_code_id: promo.id,
      code: promo.code,
      discount_type: promo.discount_type,
      discount_value: promo.discount_value,
      discount_amount: Math.round(discountAmount * 100) / 100,
      description: promo.description,
    });

  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
