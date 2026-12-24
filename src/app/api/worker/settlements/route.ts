import { settlementBooking, canSettle } from '@/lib/booking-payment';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { calculateWorkerSettlement } from '@/lib/settlement-engine';
import { supabaseAdmin } from '@/lib/supabase-server';

export async function GET(request: Request) {
  const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
  try {
    const session = await requireRole(request, 'worker');

    const earnings = await calculateWorkerSettlement(session.user_id);

    const [workerWalletRes, userWalletRes] = await Promise.all([
      supabaseAdmin
        .from('worker_wallets')
        .select('balance')
        .eq('worker_id', session.user_id)
        .maybeSingle(),
      supabaseAdmin
        .from('wallets')
        .select('balance')
        .eq('user_id', session.user_id)
        .maybeSingle()
    ]);

    const walletBalance = Number(workerWalletRes.data?.balance ?? userWalletRes.data?.balance ?? 0);

    const { data: history } = await supabaseAdmin
      .from('settlement_ledger')
      .select('*, settlement_batches(batch_reference, status),' + settlementBooking)
      .eq('worker_id', session.user_id)
      .order('created_at', { ascending: false })
      .limit(20);

    return NextResponse.json({
      balance: walletBalance,
      earnings: earnings || {
        gross_earnings: 0,
        commission: 0,
        net_earnings: 0,
        pending_amount: 0,
        processing_amount: 0,
        ready_for_payout_amount: 0,
        paid_amount: 0
      },
      history: (history || []).filter(canSettle).map(({ booking, ...row }) => row)
    }, { headers: cacheHeaders });

  } catch (error: any) {
    if (error.status === 401 || error.status === 403) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: cacheHeaders });
    }
    console.error('Error loading worker settlements:', error.message);
    return NextResponse.json({ error: 'Unable to load settlements' }, { status: 500, headers: cacheHeaders });
  }
}
