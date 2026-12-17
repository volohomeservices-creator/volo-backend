import { z } from 'zod';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin as supabaseAdminOriginal } from '@/lib/supabase-server';
const supabaseAdmin: any = supabaseAdminOriginal;
import { logAuditAction } from '@/lib/audit';
import { AuditAction } from '@/types';
import { dispatchNotification } from '@/lib/notification-dispatcher';
import { decryptData } from '@/lib/crypto';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const session = await requireRole(request, 'admin');
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data, error } = await supabaseAdmin
      .from('Partners_bank_accounts')
      .select('*, Partnerss(users(full_name, phone))')
      .order('is_verified', { ascending: false })
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) throw error;

    // Deduplicate by Partners_id so each partner appears exactly once
    const seenPartnersIds = new Set<string>();
    const uniqueAccounts: any[] = [];
    for (const account of data || []) {
      if (!seenPartnersIds.has(account.Partners_id)) {
        seenPartnersIds.add(account.Partners_id);
        uniqueAccounts.push(account);
      }
    }

    // Decrypt the account numbers before sending to admin for verification
    const decryptedData = uniqueAccounts.map(account => {
      let decryptedAccount = '';
      try {
        decryptedAccount = decryptData(account.account_number_encrypted);
      } catch (e) {
        decryptedAccount = 'Error Decrypting';
      }
      const upiId = account.upi_id || (account.branch?.startsWith('UPI:') ? account.branch.replace('UPI:', '').trim() : '');
      return {
        ...account,
        upi_id: upiId || null,
        account_number_decrypted: decryptedAccount
      };
    });

    return NextResponse.json({ accounts: decryptedData });
  } catch (error: any) {
    const status = error.status || (error.message === 'UNAUTHORIZED' ? 401 : error.message === 'FORBIDDEN' ? 403 : 500);
    return NextResponse.json({ error: error.message }, { status });
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireRole(request, 'admin');
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: body, errorResponse } = await validateBody(request, z.any());
    if (errorResponse) return errorResponse;
    const { accountId, action } = body;

    if (!accountId || !action) {
      return NextResponse.json({ error: 'Missing accountId or action' }, { status: 400 });
    }

    const isVerified = action === 'VERIFY';

    const { data: account, error: updateErr } = await supabaseAdmin
      .from('Partners_bank_accounts')
      .update({
        is_verified: isVerified,
        verification_status: isVerified ? 'VERIFIED' : 'FAILED',
        is_primary: isVerified ? true : false,
        updated_at: new Date().toISOString()
      })
      .eq('id', accountId)
      .select('Partners_id')
      .single();

    if (updateErr || !account) throw updateErr;

    // Single Account Rule: Ensure no duplicate or legacy records exist for this Partners
    if (isVerified) {
      await supabaseAdmin
        .from('Partners_bank_accounts')
        .delete()
        .eq('Partners_id', account.Partners_id)
        .neq('id', accountId);
    }

    if (isVerified) {
      try {
        const { DefaultPayoutProvider } = await import('@/lib/payouts/payout-provider');
        const provider = new DefaultPayoutProvider();
        const { data: fullAcc } = await supabaseAdmin
          .from('Partners_bank_accounts')
          .select('*, Partnerss(users(full_name, email, phone))')
          .eq('id', accountId)
          .single();

        if (fullAcc && !fullAcc.provider_fund_account_id) {
          const { data: userRec } = await supabaseAdmin
            .from('users')
            .select('full_name, email, phone')
            .eq('id', fullAcc.Partners_id)
            .maybeSingle();

          const userName = userRec?.full_name || fullAcc.account_holder_name || 'Volo Partner';
          const userEmail = userRec?.email || '';
          const userPhone = userRec?.phone || '';

          const bankAccountWithContact = {
            ...fullAcc,
            phone: userPhone,
            email: userEmail,
            account_holder_name: userName,
          };

          const contactId = await provider.createContact(fullAcc.Partners_id, userName, userEmail, userPhone);
          const fundAccountId = await provider.createFundAccount(contactId, bankAccountWithContact);
          await supabaseAdmin
            .from('Partners_bank_accounts')
            .update({
              provider_contact_id: contactId,
              provider_fund_account_id: fundAccountId,
              updated_at: new Date().toISOString()
            })
            .eq('id', accountId);
        }
      } catch (linkErr: any) {
        console.warn('[Razorpay Route] Auto-linking account on verification notice:', linkErr.message);
      }
    }

    await logAuditAction({
      admin_id: session.user_id,
      action: AuditAction.BANK_ACCOUNT_VERIFIED,
      target_type: 'Partners_bank_accounts',
      target_id: accountId,
      metadata: { is_verified: isVerified }
    });

    await dispatchNotification({
      userId: account.Partners_id,
      type: 'KYC_APPROVED' as any, // Reusing enum for now
      title: isVerified ? 'Bank Account Verified' : 'Bank Account Rejected',
      body: isVerified ? 'Your bank account has been verified for payouts.' : 'There was an issue verifying your bank account. Please update your details.',
    });

    return NextResponse.json({ success: true, is_verified: isVerified });
  } catch (error: any) {
    const status = error.status || (error.message === 'UNAUTHORIZED' ? 401 : error.message === 'FORBIDDEN' ? 403 : 500);
    return NextResponse.json({ error: error.message }, { status });
  }
}
