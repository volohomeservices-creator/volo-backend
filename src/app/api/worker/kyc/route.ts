import { z } from 'zod';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase-server';
import { ensureBucketsExist } from '@/lib/storage-setup';
import { encryptBankAccount, decryptBankAccount } from '@/lib/settlement-engine';
import { sendKycSubmissionAdminEmail, sendKycSubmissionPartnersAck } from '@/lib/email-service';
import { generatePartnersUniqueId } from '@/lib/partner-id';

export async function GET(request: Request) {
  const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;

    // Run bucket initialization checks
    await ensureBucketsExist();

    // Fetch documents metadata
    const { data: documents, error: docsErr } = await supabaseAdmin
      .from('Partners_documents')
      .select('*')
      .eq('Partners_id', PartnersId);

    if (docsErr) throw docsErr;

    // Generate signed URLs for documents
    const docsWithUrls = await Promise.all((documents || []).map(async (doc) => {
      let bucket = 'kyc-docs';
      let path = '';

      if (doc.document_type === 'PROFILE_PHOTO') {
        bucket = 'profile-images';
        path = `Partners_${PartnersId}/profile.webp`;
      } else {
        bucket = 'kyc-docs';
        const fileMap: Record<string, string> = {
          AADHAAR_FRONT: 'aadhaar-front.webp',
          AADHAAR_BACK: 'aadhaar-back.webp',
          PAN_CARD: 'pan.webp',
          SELFIE_VERIFICATION: 'selfie.webp',
          EXPERIENCE_CERTIFICATE: 'certificate.webp',
          EXPERIENCE_CERTIFICATE_1: 'certificate_1.webp',
          EXPERIENCE_CERTIFICATE_2: 'certificate_2.webp',
          EXPERIENCE_CERTIFICATE_3: 'certificate_3.webp',
          CERTIFICATE: 'certificate.webp'
        };
        const fname = fileMap[doc.document_type] || (doc.document_type.startsWith('EXPERIENCE_CERTIFICATE') ? `${doc.document_type.toLowerCase()}.webp` : 'certificate.webp');
        path = doc.file_url || `Partners_${PartnersId}/${fname}`;
      }

      const { data } = await supabaseAdmin.storage
        .from(bucket)
        .createSignedUrl(path, 3600); // 1 hour expiry

      return {
        ...doc,
        signedUrl: data?.signedUrl || null
      };
    }));

    // Fetch overall KYC status
    const { data: kycState, error: kycErr } = await supabaseAdmin
      .from('Partners_kyc')
      .select('*')
      .eq('Partners_id', PartnersId)
      .single();

    if (kycErr && kycErr.code !== 'PGRST116') throw kycErr;

    // Fetch user details for name
    const { data: userDetails } = await supabaseAdmin
      .from('users')
      .select('full_name')
      .eq('id', PartnersId)
      .single();

    // Fetch bank account details, dob, and Partners_id_code from Partnerss table
    let { data: PartnersData } = await supabaseAdmin
      .from('Partnerss')
      .select('bank_account_name, bank_account_number, bank_ifsc, dob, Partners_id_code')
      .eq('id', PartnersId)
      .maybeSingle();

    if (!PartnersData) {
      await supabaseAdmin
        .from('Partnerss')
        .insert({
          id: PartnersId,
          status: 'OFFLINE',
          kyc_status: 'PENDING'
        });

      const { data: createdPartners } = await supabaseAdmin
        .from('Partnerss')
        .select('bank_account_name, bank_account_number, bank_ifsc, dob, Partners_id_code')
        .eq('id', PartnersId)
        .maybeSingle();

      PartnersData = createdPartners;
    }

    // Fetch bank account from Partners_bank_accounts (settlement source of truth)
    let { data: primaryBank } = await supabaseAdmin
      .from('Partners_bank_accounts')
      .select('id, account_holder_name, bank_name, branch, account_type, account_last_four, ifsc_code, upi_id, is_verified, verification_status, is_primary')
      .eq('Partners_id', PartnersId)
      .eq('is_primary', true)
      .maybeSingle();

    if (!primaryBank) {
      const { data: fallbackBank } = await supabaseAdmin
        .from('Partners_bank_accounts')
        .select('id, account_holder_name, bank_name, branch, account_type, account_last_four, ifsc_code, upi_id, is_verified, verification_status, is_primary')
        .eq('Partners_id', PartnersId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      primaryBank = fallbackBank;
    }

    // Fetch skills from Partners_profiles
    const { data: profile } = await supabaseAdmin
      .from('Partners_profiles')
      .select('skills')
      .eq('Partners_id', PartnersId)
      .maybeSingle();

    // Fetch active categories (strictly active, ordered, and deduplicated)
    const { data: rawCategories } = await supabaseAdmin
      .from('service_categories')
      .select('id, name, skills')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });

    const seenCategoryNames = new Set<string>();
    const categories: Array<{ id: string; name: string; skills: string[] }> = [];
    (rawCategories || []).forEach((c: any) => {
      const normalized = (c.name || '').trim().toLowerCase();
      if (normalized && !seenCategoryNames.has(normalized)) {
        seenCategoryNames.add(normalized);
        categories.push({
          id: c.id,
          name: c.name.trim(),
          skills: Array.isArray(c.skills) ? c.skills : []
        });
      }
    });

    return NextResponse.json({
      success: true,
      documents: docsWithUrls,
      kycState: kycState || {
        Partners_id: PartnersId,
        aadhaar_status: 'PENDING',
        pan_status: 'PENDING',
        selfie_status: 'PENDING',
        overall_status: 'PENDING',
        remarks: null,
        submitted_at: null
      },
      skills: profile?.skills || [],
      categories: categories || [],
      bankDetails: {
        full_name: userDetails?.full_name || '',
        dob: PartnersData?.dob || '',
        Partners_id_code: PartnersData?.Partners_id_code || '',
        bank_account_name: primaryBank?.account_holder_name || PartnersData?.bank_account_name || '',
        account_holder_name: primaryBank?.account_holder_name || PartnersData?.bank_account_name || '',
        bank_name: primaryBank?.bank_name || '',
        branch: primaryBank?.branch || '',
        account_type: primaryBank?.account_type || 'Savings',
        bank_account_number: PartnersData?.bank_account_number || '',
        account_last_four: primaryBank?.account_last_four || (PartnersData?.bank_account_number ? PartnersData.bank_account_number.slice(-4) : ''),
        masked_account_number: primaryBank ? `•••• ${primaryBank.account_last_four}` : (PartnersData?.bank_account_number ? `•••• ${PartnersData.bank_account_number.slice(-4)}` : ''),
        bank_ifsc: primaryBank?.ifsc_code || PartnersData?.bank_ifsc || '',
        ifsc_code: primaryBank?.ifsc_code || PartnersData?.bank_ifsc || '',
        upi_id: primaryBank?.upi_id || '',
        verification_status: primaryBank?.verification_status || 'PENDING',
        is_verified: primaryBank?.is_verified ?? false
      }
    }, { headers: cacheHeaders });
  } catch (error: any) {
    console.error('Error fetching KYC documents:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500, headers: cacheHeaders }
    );
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireRole(request, 'Partners');
    const PartnersId = session.user_id;

    // Run bucket initialization checks
    await ensureBucketsExist();

    // Fetch overall kyc status
    const { data: kycState } = await supabaseAdmin
      .from('Partners_kyc')
      .select('overall_status')
      .eq('Partners_id', PartnersId)
      .single();

    if (kycState?.overall_status === 'APPROVED') {
      return NextResponse.json(
        { error: 'KYC application is already approved and locked.' },
        { status: 400 }
      );
    }

    const { data: body, errorResponse } = await validateBody(request, z.any());
    if (errorResponse) return errorResponse;
    const { document_type, file_url, file_size, mime_type, bankDetails } = body;

    // 1. Handle Bank & Personal Details Upload if sent
    if (bankDetails) {
      const {
        bank_account_name,
        account_holder_name,
        bank_account_number,
        confirm_account_number,
        bank_ifsc,
        ifsc_code,
        bank_name,
        branch,
        account_type,
        upi_id,
        full_name,
        dob,
        skills
      } = bankDetails;

      const rawHolder = (account_holder_name || bank_account_name || full_name || '').toString().trim().replace(/\s+/g, ' ');
      const cleanAccountNo = (bank_account_number || '').toString().trim();
      const cleanIfsc = (ifsc_code || bank_ifsc || '').toString().trim().toUpperCase();

      // If bank account is supplied, enforce strict validation and save to Partners_bank_accounts
      if (cleanAccountNo || cleanIfsc) {
        if (!cleanAccountNo || !/^\d{9,18}$/.test(cleanAccountNo)) {
          return NextResponse.json({
            error: 'Invalid Bank Account Number. Must be between 9 and 18 digits (numbers only).'
          }, { status: 400 });
        }

        if (confirm_account_number && cleanAccountNo !== confirm_account_number.toString().trim()) {
          return NextResponse.json({
            error: 'Bank account numbers do not match.'
          }, { status: 400 });
        }

        if (!cleanIfsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
          return NextResponse.json({
            error: 'Invalid IFSC format. Expected 11 characters starting with 4 letters followed by 0 (e.g. HDFC0001234).'
          }, { status: 400 });
        }

        if (rawHolder && (!/^[a-zA-Z\s.\-']+$/.test(rawHolder) || !/[a-zA-Z]/.test(rawHolder))) {
          return NextResponse.json({
            error: 'Account Holder Name contains invalid characters. Numbers, emojis, and symbols are not allowed.'
          }, { status: 400 });
        }

        // Resolve Bank Name & Branch if not provided
        let resolvedBankName = (bank_name || '').toString().trim();
        let resolvedBranch = (branch || '').toString().trim();
        if (!resolvedBankName) {
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 4000);
            const ifscRes = await fetch(`https://ifsc.razorpay.com/${cleanIfsc}`, { signal: controller.signal });
            clearTimeout(timeoutId);
            if (ifscRes.ok) {
              const ifscData = await ifscRes.json();
              resolvedBankName = ifscData.BANK || 'Bank';
              resolvedBranch = ifscData.BRANCH || 'Branch';
            }
          } catch (ifscErr) {
            if (!resolvedBankName) resolvedBankName = 'Bank';
          }
        }

        const cleanAccountType = ['Savings', 'Current'].includes(account_type) ? account_type : 'Savings';
        const rawUpi = (upi_id || '').toString().trim();
        const isUpiValid = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(rawUpi);

        // Encrypt account number
        const encrypted = encryptBankAccount(cleanAccountNo);
        const lastFour = cleanAccountNo.slice(-4);

        // Single Account Enforcement: Check if Partners already has a bank account record
        const { data: existingAccount } = await supabaseAdmin
          .from('Partners_bank_accounts')
          .select('id, ifsc_code, account_last_four, account_number_encrypted, is_verified, verification_status')
          .eq('Partners_id', PartnersId)
          .maybeSingle();

        if (existingAccount) {
          // Check if the account details are identical
          let isSameAccount = false;
          try {
            const existingDecrypted = decryptBankAccount(existingAccount.account_number_encrypted);
            if (existingDecrypted === cleanAccountNo && existingAccount.ifsc_code === cleanIfsc) {
              isSameAccount = true;
            }
          } catch (e) {
            if (existingAccount.account_last_four === lastFour && existingAccount.ifsc_code === cleanIfsc) {
              isSameAccount = true;
            }
          }

          const updatePayload: any = {
            account_holder_name: rawHolder || 'Partner',
            bank_name: resolvedBankName || 'Bank',
            branch: isUpiValid ? `UPI:${rawUpi}` : (resolvedBranch || 'Branch'),
            account_type: cleanAccountType,
            is_primary: true,
            updated_at: new Date().toISOString()
          };
          if (isUpiValid) {
            updatePayload.upi_id = rawUpi;
          }

          if (!isSameAccount) {
            // Details changed: update encrypted number and reset verification to PENDING
            updatePayload.account_number_encrypted = encrypted;
            updatePayload.account_last_four = lastFour;
            updatePayload.ifsc_code = cleanIfsc;
            updatePayload.is_verified = false;
            updatePayload.verification_status = 'PENDING';
            updatePayload.beneficiary_id = null;
            updatePayload.provider_fund_account_id = null;
          }

          const { error: bankUpdateErr } = await supabaseAdmin
            .from('Partners_bank_accounts')
            .update(updatePayload)
            .eq('id', existingAccount.id);

          if (bankUpdateErr) {
            console.error('[KYC Bank Account Update Error]:', bankUpdateErr.message);
          }
        } else {
          // No record exists: insert a single record
          const bankInsertPayload: any = {
            Partners_id: PartnersId,
            account_holder_name: rawHolder || 'Partner',
            bank_name: resolvedBankName || 'Bank',
            branch: isUpiValid ? `UPI:${rawUpi}` : (resolvedBranch || 'Branch'),
            account_type: cleanAccountType,
            account_number_encrypted: encrypted,
            account_last_four: lastFour,
            ifsc_code: cleanIfsc,
            is_verified: false,
            verification_status: 'PENDING',
            is_primary: true,
            updated_at: new Date().toISOString()
          };
          if (isUpiValid) {
            bankInsertPayload.upi_id = rawUpi;
          }

          const { error: bankAccErr } = await supabaseAdmin
            .from('Partners_bank_accounts')
            .insert(bankInsertPayload);

          if (bankAccErr) {
            console.error('[KYC Bank Account Insert Error]:', bankAccErr.message);
          }
        }
      }

      const updateData: any = {
        bank_account_name: rawHolder || bank_account_name,
        bank_account_number: cleanAccountNo || bank_account_number,
        bank_ifsc: cleanIfsc || bank_ifsc
      };
      if (dob) {
        const rawDob = String(dob).trim();
        const dmyMatch = rawDob.match(/^(\d{2})-(\d{2})-(\d{4})$/);
        updateData.dob = dmyMatch ? `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}` : rawDob;
      }

      // Generate Partners_id_code if not already set (format: VT{Trade}{1001})
      const { data: currentPartners } = await supabaseAdmin
        .from('Partnerss')
        .select('Partners_id_code, service_category_ids')
        .eq('id', PartnersId)
        .single();

      if (!currentPartners?.Partners_id_code) {
        // Fetch Partners profile skills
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

      const { error: updateBankErr } = await supabaseAdmin
        .from('Partnerss')
        .update(updateData)
        .eq('id', PartnersId);

      if (updateBankErr) throw updateBankErr;

      // Update full_name in users table
      if (full_name) {
        const { error: updateUserErr } = await supabaseAdmin
          .from('users')
          .update({ full_name })
          .eq('id', PartnersId);
        if (updateUserErr) throw updateUserErr;
      }

      // Save/Update skills in Partners_profiles
      if (Array.isArray(skills) && skills.length > 0) {
        const cleanSkills = skills.map((s: any) => String(s).trim()).filter(Boolean);

        const { error: profileErr } = await supabaseAdmin
          .from('Partners_profiles')
          .upsert({
            Partners_id: PartnersId,
            skills: cleanSkills,
            city: 'Bangalore',
            state: 'Karnataka',
            updated_at: new Date().toISOString()
          }, { onConflict: 'Partners_id' });

        if (profileErr) throw profileErr;

        // Match the trade/skills to the active service category ID
        try {
          const { data: dbCategories } = await supabaseAdmin
            .from('service_categories')
            .select('id, name, skills')
            .eq('is_active', true);

          let matchedCategoryId: string | null = null;
          if (dbCategories && dbCategories.length > 0) {
            for (const cat of dbCategories) {
              const catNameLower = cat.name.toLowerCase().trim();
              const hasMatchingSkill = cleanSkills.some((s: string) => {
                const sLower = s.toLowerCase().trim();
                return sLower === catNameLower ||
                  sLower.includes(catNameLower) ||
                  catNameLower.includes(sLower) ||
                  (sLower.length >= 4 && catNameLower.length >= 4 && sLower.slice(0, 4) === catNameLower.slice(0, 4)) ||
                  (Array.isArray(cat.skills) && cat.skills.some((cs: string) => cs.toLowerCase().trim() === sLower));
              });

              if (hasMatchingSkill) {
                matchedCategoryId = cat.id;
                break;
              }
            }
          }

          if (matchedCategoryId) {
            const { error: PartnersCatErr } = await supabaseAdmin
              .from('Partnerss')
              .update({
                service_category_ids: [matchedCategoryId],
                updated_at: new Date().toISOString()
              })
              .eq('id', PartnersId);

            if (PartnersCatErr) {
              console.error('[KYC API] Failed to update Partners service_category_ids:', PartnersCatErr);
            }
          }
        } catch (err) {
          console.error('[KYC API] Exception matching category:', err);
        }
      }

      // Update overall kyc status to PENDING on submission
      await supabaseAdmin
        .from('Partners_kyc')
        .update({
          overall_status: 'PENDING',
          submitted_at: new Date().toISOString(),
          remarks: null
        })
        .eq('Partners_id', PartnersId);

      // Fetch Partners user details
      const { data: PartnersUser } = await supabaseAdmin
        .from('users')
        .select('full_name, email, phone')
        .eq('id', PartnersId)
        .single();

      const PartnersDisplayName = rawHolder || full_name || PartnersUser?.full_name || 'Partner';
      const primaryTrade = Array.isArray(skills) && skills[0] ? String(skills[0]).trim() : 'General Trade';

      try {
        const { data: admins } = await supabaseAdmin
          .from('users')
          .select('id, email')
          .eq('role', 'admin');

        if (admins && admins.length > 0) {
          const adminNotifs = admins.map((adm) => ({
            user_id: adm.id,
            type: 'NEW_KYC_SUBMISSION',
            title: 'New Partner KYC Submitted',
            body: `Partner ${PartnersDisplayName} has submitted documents & details for ${primaryTrade} verification.`,
            data: {
              PartnersId,
              PartnersName: PartnersDisplayName,
              trade: primaryTrade,
              url: `/admin/partners/view?id=${PartnersId}`
            }
          }));
          await supabaseAdmin.from('notifications').insert(adminNotifs);
        }

        // Send Email Alert to Admin and Acknowledgment to Partners

        await sendKycSubmissionAdminEmail({
          PartnersId,
          PartnersName: PartnersDisplayName,
          PartnersPhone: PartnersUser?.phone || '',
          PartnersEmail: PartnersUser?.email,
          trade: primaryTrade,
        }).catch((err) => console.error('[KYC Submit] Admin email error:', err?.message || err));

        if (PartnersUser?.email) {
          await sendKycSubmissionPartnersAck({
            PartnersEmail: PartnersUser.email,
            PartnersName: PartnersDisplayName,
          }).catch((err) => console.error('[KYC Submit] Partners ack email error:', err?.message || err));
        }
      } catch (notifErr) {
        console.error('[KYC Submit] Admin notification error:', notifErr);
      }

      return NextResponse.json({ success: true, message: 'Bank and personal details updated.' });
    }

    // 2. Otherwise process Document Upload
    if (!document_type || !file_url || !file_size) {
      return NextResponse.json({ error: 'Missing document parameters' }, { status: 400 });
    }

    const validTypes = [
      'AADHAAR_FRONT',
      'AADHAAR_BACK',
      'PAN_CARD',
      'PROFILE_PHOTO',
      'SELFIE_VERIFICATION',
      'EXPERIENCE_CERTIFICATE',
      'EXPERIENCE_CERTIFICATE_1',
      'EXPERIENCE_CERTIFICATE_2',
      'EXPERIENCE_CERTIFICATE_3',
      'CERTIFICATE'
    ];
    const requiredTypes = [
      'AADHAAR_FRONT',
      'AADHAAR_BACK',
      'PAN_CARD',
      'PROFILE_PHOTO',
      'SELFIE_VERIFICATION',
      'EXPERIENCE_CERTIFICATE'
    ];
    if (!validTypes.includes(document_type)) {
      return NextResponse.json({ error: 'Invalid document type' }, { status: 400 });
    }

    // Upsert into Partners_documents
    const { error: docUpsertErr } = await supabaseAdmin
      .from('Partners_documents')
      .upsert({
        Partners_id: PartnersId,
        document_type,
        file_url,
        file_size,
        mime_type: mime_type || 'image/webp',
        status: 'PENDING',
        uploaded_at: new Date().toISOString()
      }, {
        onConflict: 'Partners_id,document_type'
      });

    if (docUpsertErr) throw docUpsertErr;

    // Sync URLs to main Partnerss table for compatibility
    let syncData: any = {};
    if (document_type === 'AADHAAR_FRONT') syncData.aadhar_front_url = file_url;
    if (document_type === 'AADHAAR_BACK') syncData.aadhar_back_url = file_url;
    if (document_type === 'PAN_CARD') syncData.pan_url = file_url;
    if (document_type === 'SELFIE_VERIFICATION') syncData.selfie_url = file_url;
    if (document_type.startsWith('EXPERIENCE_CERTIFICATE') || document_type === 'CERTIFICATE') {
      syncData.certificate_url = file_url;
    }

    if (Object.keys(syncData).length > 0) {
      const { error: syncErr } = await supabaseAdmin
        .from('Partnerss')
        .update(syncData)
        .eq('id', PartnersId);
      if (syncErr) throw syncErr;
    }

    // Update matching fields in Partners_kyc status tracker
    let kycStatusUpdate: any = {};
    if (document_type === 'AADHAAR_FRONT' || document_type === 'AADHAAR_BACK') {
      kycStatusUpdate.aadhaar_status = 'PENDING';
    }
    if (document_type === 'PAN_CARD') {
      kycStatusUpdate.pan_status = 'PENDING';
    }
    if (document_type === 'SELFIE_VERIFICATION') {
      kycStatusUpdate.selfie_status = 'PENDING';
    }
    if (document_type.startsWith('EXPERIENCE_CERTIFICATE') || document_type === 'CERTIFICATE') {
      kycStatusUpdate.certificate_status = 'PENDING';
    }

    // Get all uploaded document types for this Partners
    const { data: currentDocs } = await supabaseAdmin
      .from('Partners_documents')
      .select('document_type')
      .eq('Partners_id', PartnersId);

    const uploadedTypes = currentDocs?.map(d => d.document_type) || [];

    // Check if all requirements including at least 1 experience certificate are met
    const hasCertificate = uploadedTypes.some(t =>
      t === 'EXPERIENCE_CERTIFICATE' ||
      t === 'EXPERIENCE_CERTIFICATE_1' ||
      t === 'EXPERIENCE_CERTIFICATE_2' ||
      t === 'EXPERIENCE_CERTIFICATE_3' ||
      t === 'CERTIFICATE'
    ) || (
        document_type.startsWith('EXPERIENCE_CERTIFICATE') ||
        document_type === 'CERTIFICATE'
      );

    const hasAllDocs = requiredTypes.every(type => {
      if (type === 'EXPERIENCE_CERTIFICATE') {
        return hasCertificate;
      }
      return uploadedTypes.includes(type) || type === document_type;
    });

    if (hasAllDocs) {
      kycStatusUpdate.overall_status = 'PENDING';
      kycStatusUpdate.submitted_at = new Date().toISOString();
      // Reset remarks on resubmission
      kycStatusUpdate.remarks = null;
    }

    if (Object.keys(kycStatusUpdate).length > 0) {
      const { error: kycUpdateErr } = await supabaseAdmin
        .from('Partners_kyc')
        .update(kycStatusUpdate)
        .eq('Partners_id', PartnersId);

      if (kycUpdateErr) throw kycUpdateErr;
    }

    return NextResponse.json({
      success: true,
      message: 'Document uploaded successfully.',
      overallStatus: hasAllDocs ? 'PENDING' : 'INCOMPLETE'
    });
  } catch (error: any) {
    console.error('Error uploading KYC document:', error.message || error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: error.status || 500 }
    );
  }
}
