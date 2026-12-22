import { PayoutProvider } from './payout-types';
import { ProviderNotConfiguredError } from './payout-errors';
import { decryptData } from '../crypto';

export class CashfreePayoutProvider implements PayoutProvider {
  private clientId: string;
  private clientSecret: string;
  private baseUrl: string;
  private environment: 'production' | 'sandbox';
  private cachedToken: string | null = null;
  private tokenExpiry: number = 0; // Unix timestamp in seconds

  constructor() {
    this.clientId = process.env.CASHFREE_CLIENT_ID || '';
    this.clientSecret = process.env.CASHFREE_CLIENT_SECRET || '';
    const env = (process.env.CASHFREE_ENV || 'production').toLowerCase();
    this.environment = env === 'sandbox' || env === 'test' ? 'sandbox' : 'production';
    this.baseUrl = this.environment === 'production'
      ? 'https://payout-api.cashfree.com'
      : 'https://payout-gamma.cashfree.com';
  }

  public isLiveEnabled(): boolean {
    return process.env.CASHFREE_LIVE_PAYOUTS_ENABLED === 'true';
  }

  public getEnvironment(): string {
    return this.environment;
  }

  /**
   * Authorizes with Cashfree Payouts API and retrieves/caches a Bearer token.
   */
  async authorize(): Promise<string> {
    if (!this.clientId || !this.clientSecret) {
      throw new ProviderNotConfiguredError('CASHFREE');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    // Reuse cached token if valid for at least 5 more minutes (300 seconds buffer)
    if (this.cachedToken && this.tokenExpiry > nowSeconds + 300) {
      return this.cachedToken;
    }

    try {
      const response = await fetch(`${this.baseUrl}/payout/v1/authorize`, {
        method: 'POST',
        headers: {
          'X-Client-Id': this.clientId,
          'X-Client-Secret': this.clientSecret,
          'Content-Type': 'application/json',
        },
      });

      const data = await response.json().catch(() => null);

      if (!response.ok || !data || data.status !== 'SUCCESS') {
        const errorMsg = data?.message || `Cashfree authorization failed with status ${response.status}`;
        const subCode = data?.subCode || response.status;
        console.error(`[Cashfree Payouts] Auth failed (${subCode}): ${errorMsg}`);
        throw new Error(`Cashfree Auth Error [${subCode}]: ${errorMsg}`);
      }

      this.cachedToken = data.data.token;
      // Expiry is in seconds (or relative); handle both
      const expiry = Number(data.data.expiry);
      this.tokenExpiry = expiry > nowSeconds ? expiry : nowSeconds + 7200;
      return this.cachedToken!;
    } catch (err: any) {
      console.error('[Cashfree Payouts] Authorization network/auth exception:', err.message);
      throw err;
    }
  }

  /**
   * Retrieves the current Cashfree Payout wallet balance.
   */
  async getBalance(): Promise<{ balance: number; availableBalance: number; currency: string; isLive: boolean; raw?: any }> {
    const isLive = this.isLiveEnabled();
    const token = await this.authorize();

    const response = await fetch(`${this.baseUrl}/payout/v1/getBalance`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.status !== 'SUCCESS') {
      const msg = data?.message || `Failed to fetch Cashfree balance (${response.status})`;
      throw new Error(`Cashfree Balance Error: ${msg}`);
    }

    return {
      balance: parseFloat(data.data.balance || '0'),
      availableBalance: parseFloat(data.data.availableBalance || data.data.balance || '0'),
      currency: 'INR',
      isLive,
      raw: data.data,
    };
  }

  /**
   * Internal helper to generate a safe, deterministic Cashfree Beneficiary ID.
   */
  private generateBeneId(workerId: string): string {
    const clean = workerId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 30);
    return `volo_${clean}`;
  }

  /**
   * Creates contact / beneficiary reference on Cashfree.
   */
  async createContact(workerId: string, name: string, email: string, phone: string): Promise<string> {
    return this.generateBeneId(workerId);
  }

  /**
   * Registers worker bank account as a beneficiary on Cashfree Payouts.
   */
  async createFundAccount(contactId: string, bankAccountDetails: any): Promise<string> {
    const beneId = contactId.startsWith('volo_') ? contactId : this.generateBeneId(contactId);

    // If live payouts disabled, return the simulated/registered beneId safely
    if (!this.isLiveEnabled()) {
      return beneId;
    }

    const token = await this.authorize();

    // Decrypt account number if encrypted
    let rawAccount = bankAccountDetails?.account_number || '';
    if (!rawAccount && bankAccountDetails?.account_number_encrypted) {
      try {
        rawAccount = decryptData(bankAccountDetails.account_number_encrypted);
      } catch (e) {
        console.error('[Cashfree Payouts] Failed to decrypt account number for beneficiary registration');
      }
    }

    const cleanAccount = String(rawAccount).trim();
    const cleanIfsc = String(bankAccountDetails?.ifsc_code || '').trim().toUpperCase();
    const cleanName = String(bankAccountDetails?.account_holder_name || 'Volo Partner').trim();
    let cleanPhone = String(bankAccountDetails?.phone || '').replace(/\D/g, '').slice(-10);

    // If cleanPhone is empty or placeholder 9999999999, query real phone from users table
    if (!cleanPhone || cleanPhone === '9999999999') {
      const workerId = bankAccountDetails?.worker_id;
      if (workerId) {
        try {
          const { supabaseAdmin } = await import('@/lib/supabase-server');
          const { data: userRec } = await supabaseAdmin
            .from('users')
            .select('phone, email, full_name')
            .eq('id', workerId)
            .maybeSingle();
          if (userRec?.phone) {
            cleanPhone = String(userRec.phone).replace(/\D/g, '').slice(-10);
          }
          if (userRec?.email && (!bankAccountDetails?.email || !bankAccountDetails.email.includes('@'))) {
            bankAccountDetails.email = userRec.email;
          }
        } catch (uErr) {
          console.warn('[Cashfree Payouts] Failed to look up worker user record:', uErr);
        }
      }
    }
    if (!cleanPhone) cleanPhone = '9999999999';

    const cleanEmail = (bankAccountDetails?.email && bankAccountDetails.email.includes('@'))
      ? bankAccountDetails.email
      : (cleanPhone !== '9999999999' ? `partner.${cleanPhone}@voloapp.in` : `${beneId}@volopartner.in`);

    const payload = {
      beneId,
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      bankAccount: cleanAccount,
      ifsc: cleanIfsc,
      address1: 'VOLO Marketplace Partner Network',
    };

    const response = await fetch(`${this.baseUrl}/payout/v1/addBeneficiary`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => null);

    // If already exists (subCode 409 or message contains "already exist"), check if we need to sync updated real phone/email
    if (data?.subCode === '409' || (data?.message && data.message.toLowerCase().includes('already exist'))) {
      if (cleanPhone && cleanPhone !== '9999999999') {
        try {
          // Remove outdated beneficiary and re-register with updated real phone and email
          await fetch(`${this.baseUrl}/payout/v1/removeBeneficiary`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ beneId }),
          });

          await fetch(`${this.baseUrl}/payout/v1/addBeneficiary`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          });
        } catch (syncErr) {
          console.warn('[Cashfree Payouts] Notice re-syncing beneficiary:', syncErr);
        }
      }
      return beneId;
    }

    if (!response.ok || !data || data.status !== 'SUCCESS') {
      const msg = data?.message || `Beneficiary registration failed with status ${response.status}`;
      console.warn(`[Cashfree Payouts] Add Beneficiary warning (${data?.subCode}): ${msg}`);
      // If error is benign or already registered, proceed with beneId
      if (data?.subCode === '400' && msg.toLowerCase().includes('exist')) {
        return beneId;
      }
      throw new Error(`Cashfree Beneficiary Error: ${msg}`);
    }

    return beneId;
  }

  /**
   * Executes a payout transfer to the registered beneficiary.
   */
  /**
   * Executes a payout transfer using Cashfree Payouts V2 Standard Transfers API.
   */
  async createPayout(
    fundAccountId: string,
    amount: number,
    referenceId: string,
    bankAccountDetails?: any,
    preferredMode: 'upi' | 'banktransfer' | 'auto' = 'upi'
  ): Promise<{ providerPayoutId: string; status: string; utr?: string | null; isLive: boolean }> {
    const isLive = this.isLiveEnabled();

    // Guard: If live payouts disabled, simulate transfer safely without moving real money
    if (!isLive) {
      console.log(`[Cashfree Payouts Simulation] Transfer guarded (CASHFREE_LIVE_PAYOUTS_ENABLED=false). Simulating payout for reference: ${referenceId}`);
      const simReference = `cf_sim_${referenceId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20)}`;
      return {
        providerPayoutId: simReference,
        status: 'simulation_ready',
        isLive: false,
      };
    }

    if (!this.clientId || !this.clientSecret) {
      throw new ProviderNotConfiguredError('CASHFREE');
    }

    const transferId = `trf_${referenceId.replace(/[^a-zA-Z0-9_]/g, '')}`;
    const formattedAmount = Number(amount).toFixed(2);

    // Extract & decrypt recipient bank details
    let rawAccount = bankAccountDetails?.account_number || '';
    if (!rawAccount && bankAccountDetails?.account_number_encrypted) {
      try {
        rawAccount = decryptData(bankAccountDetails.account_number_encrypted);
      } catch (e) {
        console.error('[Cashfree Payouts] Failed to decrypt account number for transfer payload');
      }
    }

    const cleanAccount = String(rawAccount || '').trim();
    const cleanIfsc = String(bankAccountDetails?.ifsc_code || '').trim().toUpperCase();
    const cleanName = String(bankAccountDetails?.account_holder_name || 'Volo Partner').trim();
    let cleanPhone = String(bankAccountDetails?.phone || '').replace(/\D/g, '').slice(-10);

    if (!cleanPhone || cleanPhone === '9999999999') {
      const workerId = bankAccountDetails?.worker_id;
      if (workerId) {
        try {
          const { supabaseAdmin } = await import('@/lib/supabase-server');
          const { data: userRec } = await supabaseAdmin
            .from('users')
            .select('phone, email, full_name')
            .eq('id', workerId)
            .maybeSingle();
          if (userRec?.phone) {
            cleanPhone = String(userRec.phone).replace(/\D/g, '').slice(-10);
          }
          if (userRec?.email && (!bankAccountDetails?.email || !bankAccountDetails.email.includes('@'))) {
            bankAccountDetails.email = userRec.email;
          }
        } catch (uErr) {
          console.warn('[Cashfree Payouts] Failed to look up worker user record:', uErr);
        }
      }
    }
    if (!cleanPhone) cleanPhone = '9999999999';

    const cleanEmail = (bankAccountDetails?.email && bankAccountDetails.email.includes('@'))
      ? bankAccountDetails.email
      : (cleanPhone !== '9999999999' ? `partner.${cleanPhone}@voloapp.in` : `partner.${fundAccountId}@voloapp.in`);

    const v2BaseUrl = this.environment === 'production'
      ? 'https://api.cashfree.com/payout'
      : 'https://sandbox.cashfree.com/payout';

    // Check if recipient has registered a valid UPI VPA
    const rawUpi = (
      bankAccountDetails?.upi_id ||
      (bankAccountDetails?.branch?.startsWith('UPI:') ? bankAccountDetails.branch.replace('UPI:', '') : '') ||
      ''
    ).trim();
    const isUpiValid = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(rawUpi);

    const forceBank = preferredMode === 'banktransfer';
    let payload: any;
    if (isUpiValid && !forceBank) {
      console.log(`[Cashfree Payouts] Executing transfer via UPI mode to VPA: ${rawUpi}`);
      payload = {
        transfer_id: transferId,
        transfer_amount: Number(formattedAmount),
        transfer_mode: 'upi',
        remarks: 'VOLO Weekly Settlement',
        beneficiary_details: {
          beneficiary_name: cleanName,
          beneficiary_instrument_details: {
            vpa: rawUpi,
          },
          beneficiary_contact_details: {
            beneficiary_phone: cleanPhone,
            beneficiary_email: cleanEmail,
          },
        },
      };
    } else {
      payload = {
        transfer_id: transferId,
        transfer_amount: Number(formattedAmount),
        transfer_mode: 'banktransfer',
        remarks: 'VOLO Weekly Settlement',
      };

      if (cleanAccount && cleanIfsc) {
        payload.beneficiary_details = {
          beneficiary_name: cleanName,
          beneficiary_instrument_details: {
            bank_account_number: cleanAccount,
            bank_ifsc: cleanIfsc,
          },
          beneficiary_contact_details: {
            beneficiary_phone: cleanPhone,
            beneficiary_email: cleanEmail,
          },
        };
      } else {
        payload.beneficiary_details = {
          beneficiary_id: fundAccountId,
        };
      }
    }

    let response: Response;
    try {
      response = await fetch(`${v2BaseUrl}/transfers`, {
        method: 'POST',
        headers: {
          'x-client-id': this.clientId,
          'x-client-secret': this.clientSecret,
          'x-api-version': '2024-01-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (networkErr: any) {
      console.error(`[Cashfree Payouts] Network error requesting transfer ${transferId}:`, networkErr);
      const uncertainErr: any = new Error(`Network timeout contacting Cashfree. Transfer may be pending with ID: ${transferId}`);
      uncertainErr.isUncertain = true;
      uncertainErr.transferId = transferId;
      throw uncertainErr;
    }

    const data = await response.json().catch(() => null);

    if (!response.ok || !data) {
      const msg = data?.message || data?.status_description || `Cashfree transfer request failed with HTTP ${response.status}`;
      console.error(`[Cashfree Payouts] Transfer rejected:`, msg);
      throw Object.assign(new Error(`Cashfree Transfer Error: ${msg}`), {
        isUncertain: !data || response.status >= 500 || [408, 409].includes(response.status),
        transferId,
      });
    }

    if (data.status === 'ERROR') {
      throw new Error(`Cashfree Transfer Error [${data.subCode}]: ${data.message}`);
    }

    const cfStatus = (data.status || data.status_code || 'PENDING').toUpperCase();
    let mappedStatus = 'processing';
    if (cfStatus === 'SUCCESS') mappedStatus = 'processed';
    else if (cfStatus === 'FAILED' || cfStatus === 'REJECTED') mappedStatus = 'failed';
    else if (cfStatus === 'REVERSED') mappedStatus = 'reversed';
    else if (cfStatus === 'RECEIVED' || cfStatus === 'PENDING') mappedStatus = 'processing';

    const providerRef = data.cf_transfer_id ? String(data.cf_transfer_id) : (data.transfer_id || transferId);
    return {
      providerPayoutId: providerRef,
      status: mappedStatus,
      utr: data.utr || null,
      isLive: true,
    };
  }

  /**
   * Fetches the authoritative status of a transfer from Cashfree V2.
   */
  async fetchPayoutStatus(
    providerPayoutId: string
  ): Promise<{ status: string; utr: string | null; failureReason: string | null; raw?: any }> {
    if (providerPayoutId.startsWith('cf_sim_')) {
      return {
        status: 'simulation_ready',
        utr: null,
        failureReason: null,
      };
    }

    const v2BaseUrl = this.environment === 'production'
      ? 'https://api.cashfree.com/payout'
      : 'https://sandbox.cashfree.com/payout';

    const isCfTransferId = /^\d+$/.test(providerPayoutId);
    const queryParam = isCfTransferId
      ? `cf_transfer_id=${encodeURIComponent(providerPayoutId)}`
      : `transfer_id=${encodeURIComponent(providerPayoutId)}`;

    let response = await fetch(`${v2BaseUrl}/transfers?${queryParam}`, {
      method: 'GET',
      headers: {
        'x-client-id': this.clientId,
        'x-client-secret': this.clientSecret,
        'x-api-version': '2024-01-01',
        'Content-Type': 'application/json',
      },
    });

    let data = await response.json().catch(() => null);

    // If initial query didn't find the transfer, try the alternative query param as fallback
    if ((!response.ok || !data || data.status === 'ERROR') && !isCfTransferId) {
      const fallbackResp = await fetch(`${v2BaseUrl}/transfers?cf_transfer_id=${encodeURIComponent(providerPayoutId)}`, {
        method: 'GET',
        headers: {
          'x-client-id': this.clientId,
          'x-client-secret': this.clientSecret,
          'x-api-version': '2024-01-01',
          'Content-Type': 'application/json',
        },
      });
      const fallbackData = await fallbackResp.json().catch(() => null);
      if (fallbackResp.ok && fallbackData && fallbackData.status !== 'ERROR') {
        response = fallbackResp;
        data = fallbackData;
      }
    }

    if (!response.ok || !data) {
      const msg = data?.message || data?.status_description || `Failed to fetch transfer status (${response.status})`;
      return {
        status: 'unknown',
        utr: null,
        failureReason: msg,
      };
    }

    const payloadObj = data?.data || data;
    const cfStatus = (payloadObj.status || payloadObj.status_code || '').toUpperCase();
    let status = 'processing';
    if (cfStatus === 'SUCCESS') status = 'processed';
    else if (cfStatus === 'FAILED' || cfStatus === 'REJECTED') status = 'failed';
    else if (cfStatus === 'REVERSED') status = 'reversed';
    else if (cfStatus === 'PENDING' || cfStatus === 'RECEIVED') status = 'processing';

    return {
      status,
      utr: payloadObj.utr || null,
      failureReason: payloadObj.status_description || payloadObj.message || null,
      raw: data,
    };
  }

  /**
   * Server-side syntax and IFSC check for bank details.
   */
  async verifyBankAccount(bankAccountDetails: any): Promise<boolean> {
    const ifsc = (bankAccountDetails?.ifsc_code || '').trim().toUpperCase();
    let accountNo = (bankAccountDetails?.account_number || '').trim();

    if (!accountNo && bankAccountDetails?.account_number_encrypted) {
      try {
        accountNo = decryptData(bankAccountDetails.account_number_encrypted).trim();
      } catch {
        return false;
      }
    }

    const ifscValid = /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc);
    const accountValid = /^\d{9,18}$/.test(accountNo);
    return ifscValid && accountValid;
  }
}
