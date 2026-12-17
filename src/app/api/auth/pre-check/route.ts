import { preCheckSchema } from '@/lib/schemas';
import { validateBody } from '@/lib/zod-validator';
import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { supabaseAdmin } from '@/lib/supabase-server';
import { isRateLimited } from '@/lib/rate-limit';
import { verifyRecaptchaToken } from '@/lib/recaptcha-server';

export async function POST(request: Request) {
  const cacheHeaders = { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
  try {
    const validation = await validateBody(request, preCheckSchema);
    if (!validation.success) {
      console.error('[Pre-Check] Validation failed:', validation.errorResponse);
      return validation.errorResponse;
    }
    const { phone, role, email, deviceToken, recaptchaToken } = validation.data;

    // Verify reCAPTCHA token if provided
    if (recaptchaToken) {
      const recaptchaResult = await verifyRecaptchaToken(recaptchaToken, 'LOGIN');
      if (!recaptchaResult.success) {
        console.error('[Pre-Check] reCAPTCHA failed:', recaptchaResult.reason);
        return NextResponse.json(
          { error: `Verification failed. Please try again. Reason: ${recaptchaResult.reason}` }, 
          { status: 400, headers: cacheHeaders }
        );
      }
    }

    if (!phone) {
      return NextResponse.json({ error: 'Phone number is required' }, { status: 400, headers: cacheHeaders });
    }

    // Standardize E.164 phone formatting and variants
    const clean10Digits = phone.replace(/\D/g, '').slice(-10);
    const formattedPhone = `+91${clean10Digits}`;
    const phoneVariants = Array.from(new Set([phone, formattedPhone, clean10Digits]));

    // Query user from database across phone variants
    const { data: user, error } = await supabaseAdmin
      .from('users')
      .select('id, email, is_active, is_suspended, pin_hash, role')
      .in('phone', phoneVariants)
      .maybeSingle();

    if (error) {
      console.error('[Pre-Check] DB error querying user:', error);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: cacheHeaders });
    }

    if (!user) {
      if (email) {
        const cleanEmail = email.trim().toLowerCase();
        const { data: emailOwner } = await supabaseAdmin
          .from('users')
          .select('id')
          .eq('email', cleanEmail)
          .maybeSingle();

        if (emailOwner) {
          return NextResponse.json(
            {
              error: 'EMAIL_ALREADY_EXISTS',
              message: 'This email address is already registered with another account. Please use a different email address.',
            },
            { status: 409, headers: cacheHeaders }
          );
        }
      }

      // User doesn't exist, must register via OTP
      return NextResponse.json({
        authMethod: 'otp_required',
        isRegistered: false,
        hasEmail: false
      }, { headers: cacheHeaders });
    }

    // Check if account role matches the requested portal role
    if (role && user.role !== role) {
      const registeredPortal = user.role === 'customer' ? 'Customer Portal' : 'Partner Portal';
      return NextResponse.json({
        error: 'UNAUTHORIZED_ROLE',
        userRole: user.role,
        message: `This phone number is registered as a ${user.role === 'customer' ? 'Customer' : 'Partner'}. Please switch to the ${registeredPortal} to continue.`
      }, { status: 403, headers: cacheHeaders });
    }

    // Check if account is active and not suspended
    if (!user.is_active || user.is_suspended) {
      return NextResponse.json({ error: 'ACCOUNT_BLOCKED' }, { status: 403, headers: cacheHeaders });
    }

    const hasEmail = !!user.email;

    // If they have a PIN set, always require PIN login to avoid redundant OTP requests.
    if (user.pin_hash) {
      return NextResponse.json({
        authMethod: 'pin_required',
        isRegistered: true,
        hasEmail
      }, { headers: cacheHeaders });
    }

    // Check if device token matches a registered trusted device
    if (deviceToken) {
      const deviceTokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
      const { data: device, error: deviceError } = await supabaseAdmin
        .from('trusted_devices')
        .select('id, is_active')
        .eq('user_id', user.id)
        .eq('device_token_hash', deviceTokenHash)
        .eq('is_active', true)
        .maybeSingle();

      if (!deviceError && device && device.is_active) {
        return NextResponse.json({
          authMethod: 'trusted_device',
          isRegistered: true,
          hasEmail
        }, { headers: cacheHeaders });
      }
    }

    // Default back to OTP login for untrusted devices without a PIN
    return NextResponse.json({
      authMethod: 'otp_required',
      isRegistered: true,
      hasEmail
    }, { headers: cacheHeaders });

  } catch (err) {
    console.error('[Pre-Check] Unhandled exception:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: cacheHeaders });
  }
}
