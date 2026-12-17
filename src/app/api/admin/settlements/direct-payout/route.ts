import { z } from 'zod';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin as supabaseAdminOriginal } from '@/lib/supabase-server';
const supabaseAdmin: any = supabaseAdminOriginal;
import { logAuditAction } from '@/lib/audit';
import { AuditAction } from '@/types';
import { dispatchNotification } from '@/lib/notification-dispatcher';
import { CashfreePayoutProvider } from '@/lib/payouts/cashfree-payout-provider';

export const dynamic = 'force-dynamic';

const directPayoutSchema = z.object({
  PartnersId: z.string().uuid(),
  amount: z.number().positive('Amount must be greater than 0'),
  payoutSource: z.enum(['WALLET_DEDUCTION', 'DIRECT_BONUS']),
  payoutType: z.enum(['REFERRAL_BONUS', 'SIGNUP_BONUS', 'WALLET_WITHDRAWAL', 'INCENTIVE', 'OTHER']).optional(),
  preferredMode: z.enum(['banktransfer', 'upi']).default('banktransfer'),
  remarks: z.string().optional()
});

// GET: Return all direct / promotional payouts and eligible partners with bank accounts
export async function GET(request: Request) {
  try {
    const session = await requireRole(request, 'admin');
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    // 1. Fetch referral payouts ONLY (do NOT return job settlements here)
    const { data: payouts, error: pErr } = await supabaseAdmin
      .from('payouts')
      .select(`
        id,
        Partners_id,
        settlement_batch_id,
        amount,
        provider,
        provider_reference,
        provider_status,
        utr_number,
        status,
        payout_mode,
        payout_type,
        remarks,
        failure_reason,
        processed_at,
        created_at,
        Partnerss:Partnerss!inner (
          id,
          users:users!inner (
            id,
            full_name,
            phone
          )
        )
      `)
      .in('payout_type', ['REFERRAL_BONUS', 'SIGNUP_BONUS'])
      .order('created_at', { ascending: false })
      .limit(100);

    if (pErr) {
      console.error('[Direct Payout API] Error querying referral payouts:', pErr);
    }

    // 2. Fetch all referrals to compute pending referral rewards awaiting disbursal
    const { data: referrals, error: rErr } = await supabaseAdmin
      .from('referrals')
      .select(`
        id,
        referrer_id,
        referred_user_id,
        referral_code,
        status,
        reward_amount,
        referee_reward_amount,
        created_at,
        role,
        rewarded_at,
        referee_rewarded_at,
        referrer:users!referrals_referrer_id_fkey(id, full_name, phone),
        referred:users!referrals_referred_user_id_fkey(id, full_name, phone)
      `)
      .order('created_at', { ascending: false });

    if (rErr) {
      console.error('[Direct Payout API] Error querying referrals:', rErr);
    }

    // 3. Fetch all registered bank accounts with Partners and user details
    const { data: bankAccounts, error: bErr } = await supabaseAdmin
      .from('Partners_bank_accounts')
      .select(`
        id,
        Partners_id,
        bank_name,
        account_last_four,
        ifsc_code,
        upi_id,
        is_verified,
        is_primary,
        account_holder_name,
        Partnerss:Partnerss!inner (
          id,
          users:users!inner (
            id,
            full_name,
            phone
          )
        )
      `)
      .order('created_at', { ascending: false });

    if (bErr) {
      console.error('[Direct Payout API] Error querying bank accounts:', bErr);
    }

    // 4. Fetch wallets to pair with bank accounts
    const { data: wallets } = await supabaseAdmin
      .from('Partners_wallets')
      .select('Partners_id, balance');

    const walletMap = new Map<string, number>();
    (wallets || []).forEach((w: any) => {
      walletMap.set(w.Partners_id, Number(w.balance || 0));
    });

    // Format eligible partners with their verified bank accounts & balances
    const PartnerssMap = new Map<string, any>();
    (bankAccounts || []).forEach((b: any) => {
      const wId = b.Partners_id;
      const userName = b.Partnerss?.users?.full_name || b.account_holder_name || 'Partner';
      const userPhone = b.Partnerss?.users?.phone || 'N/A';
      const balance = walletMap.get(wId) ?? 0;

      // Keep primary bank account or first verified
      if (!PartnerssMap.has(wId) || (b.is_primary && !PartnerssMap.get(wId).is_primary)) {
        PartnerssMap.set(wId, {
          PartnersId: wId,
          fullName: userName,
          phone: userPhone,
          bankName: b.bank_name,
          accountLastFour: b.account_last_four,
          ifscCode: b.ifsc_code,
          upiId: b.upi_id,
          isVerified: b.is_verified,
          isPrimary: b.is_primary,
          walletBalance: balance
        });
      }
    });

    const referralPayoutsList = payouts || [];

    // 5. Compute pending referral payouts awaiting execution
    const pendingReferrals: any[] = [];
    (referrals || []).forEach((ref: any) => {
      // A. Referrer Reward (Invite Bonus)
      const refReward = Number(ref.reward_amount || 0);
      if (refReward > 0 && ref.referrer_id) {
        const paidToReferrer = referralPayoutsList
          .filter((p: any) => p.Partners_id === ref.referrer_id && ['PAID', 'PROCESSING'].includes(p.status))
          .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);

        const pending = Math.max(0, refReward - paidToReferrer);
        const bank = (bankAccounts || []).find((b: any) => b.Partners_id === ref.referrer_id);
        const walletBal = walletMap.get(ref.referrer_id) ?? 0;

        if (pending > 0) {
          pendingReferrals.push({
            id: `ref_referrer_${ref.id}`,
            referralId: ref.id,
            PartnersId: ref.referrer_id,
            PartnersName: ref.referrer?.full_name || 'Referrer Partner',
            phone: ref.referrer?.phone || 'N/A',
            role: 'REFERRER',
            typeLabel: 'Referral Invite Bonus',
            referralCode: ref.referral_code,
            counterpartName: ref.referred?.full_name || 'Invited Partner',
            counterpartPhone: ref.referred?.phone || '',
            totalReward: refReward,
            disbursedAmount: paidToReferrer,
            pendingAmount: pending,
            walletBalance: walletBal,
            bankName: bank?.bank_name || null,
            accountLastFour: bank?.account_last_four || null,
            ifscCode: bank?.ifsc_code || null,
            upiId: bank?.upi_id || null,
            isBankVerified: bank?.is_verified ?? false,
            hasBank: !!bank,
            createdAt: ref.created_at,
            rewardedAt: ref.rewarded_at
          });
        }
      }

      // B. Referee Reward (Sign-up Welcome Bonus)
      const refereeReward = Number(ref.referee_reward_amount || 0);
      if (refereeReward > 0 && ref.referred_user_id) {
        const paidToReferee = referralPayoutsList
          .filter((p: any) => p.Partners_id === ref.referred_user_id && ['PAID', 'PROCESSING'].includes(p.status))
          .reduce((sum: number, p: any) => sum + Number(p.amount || 0), 0);

        const pending = Math.max(0, refereeReward - paidToReferee);
        const bank = (bankAccounts || []).find((b: any) => b.Partners_id === ref.referred_user_id);
        const walletBal = walletMap.get(ref.referred_user_id) ?? 0;

        if (pending > 0) {
          pendingReferrals.push({
            id: `ref_referee_${ref.id}`,
            referralId: ref.id,
            PartnersId: ref.referred_user_id,
            PartnersName: ref.referred?.full_name || 'New Partner',
            phone: ref.referred?.phone || 'N/A',
            role: 'REFEREE',
            typeLabel: 'Sign-up Welcome Bonus',
            referralCode: ref.referral_code,
            counterpartName: ref.referrer?.full_name || 'Inviting Partner',
            counterpartPhone: ref.referrer?.phone || '',
            totalReward: refereeReward,
            disbursedAmount: paidToReferee,
            pendingAmount: pending,
            walletBalance: walletBal,
            bankName: bank?.bank_name || null,
            accountLastFour: bank?.account_last_four || null,
            ifscCode: bank?.ifsc_code || null,
            upiId: bank?.upi_id || null,
            isBankVerified: bank?.is_verified ?? false,
            hasBank: !!bank,
            createdAt: ref.created_at,
            rewardedAt: ref.referee_rewarded_at || ref.rewarded_at
          });
        }
      }
    });

    const formattedPayouts = referralPayoutsList.map((p: any) => {
      const bank = (bankAccounts || []).find((b: any) => b.Partners_id === p.Partners_id);
      return {
        id: p.id,
        PartnersId: p.Partners_id,
        fullName: p.Partnerss?.users?.full_name || 'Partner',
        phone: p.Partnerss?.users?.phone || 'N/A',
        amount: Number(p.amount || 0),
        status: p.status,
        provider: p.provider,
        providerReference: p.provider_reference,
        providerStatus: p.provider_status,
        utrNumber: p.utr_number,
        payoutMode: p.payout_mode,
        payoutType: p.payout_type || 'REFERRAL_BONUS',
        remarks: p.remarks,
        failureReason: p.failure_reason,
        bankName: bank?.bank_name || 'Bank',
        accountLastFour: bank?.account_last_four || '',
        createdAt: p.created_at,
        processedAt: p.processed_at
      };
    });

    return NextResponse.json({
      success: true,
      pendingReferrals,
      payouts: formattedPayouts,
      partners: Array.from(PartnerssMap.values())
    });
  } catch (error: any) {
    console.error('[Direct Payout API GET Error]:', error);
    return NextResponse.json({ error: error.message || 'Failed to load payouts' }, { status: 500 });
  }
}

// POST: Execute a direct Cashfree payout to a partner
export async function POST(request: Request) {
  try {
    const session = await requireRole(request, 'admin');
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: body, errorResponse } = await validateBody(request, directPayoutSchema);
    if (errorResponse) return errorResponse;

    const { PartnersId, amount, payoutSource, payoutType, preferredMode, remarks } = body;

    // 1. Fetch user & Partners info
    const { data: userRec, error: uErr } = await supabaseAdmin
      .from('users')
      .select('id, full_name, phone, email')
      .eq('id', PartnersId)
      .maybeSingle();

    if (uErr || !userRec) {
      return NextResponse.json({ error: 'Partners user account not found.' }, { status: 404 });
    }

    // 2. Fetch partner's bank account
    let { data: bankAccount } = await supabaseAdmin
      .from('Partners_bank_accounts')
      .select('*')
      .eq('Partners_id', PartnersId)
      .eq('is_primary', true)
      .maybeSingle();

    if (!bankAccount) {
      const { data: fallbackBank } = await supabaseAdmin
        .from('Partners_bank_accounts')
        .select('*')
        .eq('Partners_id', PartnersId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      bankAccount = fallbackBank;
    }

    if (!bankAccount) {
      return NextResponse.json({
        error: 'Partner does not have a registered bank account. Add or verify a bank account first.'
      }, { status: 400 });
    }

    // 3. If deducting from wallet, check wallet balance
    let currentWalletBalance = 0;
    let walletId = '';
    if (payoutSource === 'WALLET_DEDUCTION') {
      const { data: wallet, error: wErr } = await supabaseAdmin
        .from('Partners_wallets')
        .select('id, balance')
        .eq('Partners_id', PartnersId)
        .maybeSingle();

      if (wErr || !wallet) {
        return NextResponse.json({ error: 'Partner wallet record not found.' }, { status: 404 });
      }

      currentWalletBalance = Number(wallet.balance || 0);
      walletId = wallet.id;

      if (currentWalletBalance < amount) {
        return NextResponse.json({
          error: `Insufficient wallet balance. Current Balance: ₹${currentWalletBalance.toFixed(2)}, Requested: ₹${amount.toFixed(2)}.`
        }, { status: 400 });
      }
    }

    // 4. Initialize Cashfree Payout Provider
    const provider = new CashfreePayoutProvider();
    const isLive = provider.isLiveEnabled();
    const userName = userRec.full_name || bankAccount.account_holder_name || 'Partner';
    const userPhone = userRec.phone || bankAccount.phone || '';
    const userEmail = userRec.email || bankAccount.email || '';

    const bankAccountWithContact = {
      ...bankAccount,
      phone: userPhone,
      email: userEmail,
      account_holder_name: userName
    };

    // 5. Register / sync Cashfree Contact and Beneficiary
    const contactId = await provider.createContact(PartnersId, userName, userEmail, userPhone);
    const fundAccountId = await provider.createFundAccount(contactId, bankAccountWithContact);

    await supabaseAdmin
      .from('Partners_bank_accounts')
      .update({
        beneficiary_id: fundAccountId,
        provider_contact_id: contactId,
        provider_fund_account_id: fundAccountId,
        updated_at: new Date().toISOString()
      })
      .eq('id', bankAccount.id);

    // 6. Execute Transfer via Cashfree
    const cleanRef = `dp_${Date.now()}_${PartnersId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6)}`;
    const effectiveMode = (preferredMode === 'banktransfer' || !bankAccount.upi_id) ? 'banktransfer' : 'upi';

    let transferResult: any;
    try {
      transferResult = await provider.createPayout(
        fundAccountId,
        amount,
        cleanRef,
        bankAccountWithContact,
        effectiveMode
      );
    } catch (err: any) {
      console.error('[Direct Payout API] Cashfree Transfer failed:', err);
      return NextResponse.json({
        error: `Cashfree Transfer Error: ${err.message || 'Transfer failed at provider'}`
      }, { status: 502 });
    }

    const isSuccess = ['processed', 'SUCCESS', 'SUCCESSFUL', 'simulation_ready'].includes(transferResult.status);
    const isFailed = ['failed', 'rejected', 'FAILED', 'REJECTED'].includes(transferResult.status);
    const finalStatus = isSuccess ? 'PAID' : isFailed ? 'FAILED' : 'PROCESSING';

    const resolvedPayoutType = payoutType || (payoutSource === 'WALLET_DEDUCTION' ? 'WALLET_WITHDRAWAL' : 'DIRECT_BONUS');
    const resolvedRemarks = remarks || (
      payoutSource === 'WALLET_DEDUCTION'
        ? `Partner Wallet withdrawal to ${bankAccount.bank_name} (...${bankAccount.account_last_four})`
        : `Direct promotion bonus to ${bankAccount.bank_name} (...${bankAccount.account_last_four})`
    );

    // 7. Insert Record into payouts table
    const { data: insertedPayout, error: insErr } = await supabaseAdmin
      .from('payouts')
      .insert({
        Partners_id: PartnersId,
        amount: Number(amount.toFixed(2)),
        provider: 'CASHFREE',
        provider_reference: transferResult.providerPayoutId,
        provider_status: transferResult.status?.toUpperCase() || (isSuccess ? 'PROCESSED' : 'PROCESSING'),
        utr_number: transferResult.utr || null,
        status: finalStatus,
        payout_mode: effectiveMode.toUpperCase(),
        payout_type: resolvedPayoutType,
        remarks: resolvedRemarks,
        processed_at: isSuccess ? new Date().toISOString() : null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .select('*')
      .single();

    if (insErr) {
      console.error('[Direct Payout API] Error recording payout row:', insErr);
    }

    // 8. If WALLET_DEDUCTION and not failed, debit the partner wallet
    let newBalance = currentWalletBalance;
    if (payoutSource === 'WALLET_DEDUCTION' && !isFailed) {
      newBalance = Number((currentWalletBalance - amount).toFixed(2));
      await supabaseAdmin
        .from('Partners_wallets')
        .update({
          balance: newBalance,
          updated_at: new Date().toISOString()
        })
        .eq('Partners_id', PartnersId);

      await supabaseAdmin
        .from('wallet_transactions')
        .insert({
          Partners_id: PartnersId,
          type: 'DEBIT',
          amount: amount,
          balance_before: currentWalletBalance,
          balance_after: newBalance,
          description: `Bank withdrawal to ${bankAccount.bank_name} (...${bankAccount.account_last_four}) - Ref: ${transferResult.providerPayoutId}`
        });
    }

    // 9. Dispatch notification to partner
    try {
      await dispatchNotification({
        userId: PartnersId,
        type: 'PAYOUT_PROCESSED',
        title: 'Bank Transfer Received! 💸',
        body: `₹${amount.toFixed(2)} has been transferred to your ${bankAccount.bank_name} account (...${bankAccount.account_last_four})${transferResult.utr ? ` with UTR ${transferResult.utr}` : ''}.`,
        data: {
          payoutId: insertedPayout?.id,
          utr: transferResult.utr,
          amount: String(amount)
        }
      });
    } catch (nErr) {
      console.warn('[Direct Payout API] Notification dispatch error:', nErr);
    }

    // 10. Audit log
    try {
      await logAuditAction({
        admin_id: session.user_id,
        action: 'PAYOUT_EXECUTED' as AuditAction,
        target_type: 'payouts',
        target_id: insertedPayout?.id || cleanRef,
        metadata: {
          PartnersId,
          amount,
          payoutSource,
          payoutType: resolvedPayoutType,
          bankName: bankAccount.bank_name,
          accountLastFour: bankAccount.account_last_four,
          utr: transferResult.utr,
          transferId: transferResult.providerPayoutId,
          isLive
        }
      });
    } catch (aErr) {
      console.warn('[Direct Payout API] Audit log error:', aErr);
    }

    return NextResponse.json({
      success: true,
      message: `Successfully initiated ₹${amount} payout to ${userName} via Cashfree (${effectiveMode.toUpperCase()})`,
      payout: insertedPayout,
      transferId: transferResult.providerPayoutId,
      utr: transferResult.utr,
      status: finalStatus,
      isLive,
      newWalletBalance: payoutSource === 'WALLET_DEDUCTION' ? newBalance : undefined
    });
  } catch (error: any) {
    console.error('[Direct Payout API POST Error]:', error);
    const status = error.status || (error.message === 'UNAUTHORIZED' ? 401 : error.message === 'FORBIDDEN' ? 403 : 500);
    return NextResponse.json({ error: error.message || 'Internal server error processing payout' }, { status });
  }
}
