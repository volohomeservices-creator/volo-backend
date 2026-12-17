import { supabaseAdmin } from '../supabase-server';
import { getDistance } from '../haversine';
import { dispatchNotification } from '../notification-dispatcher';
import { logAuditAction } from '../audit';
import { AuditAction } from '@/types';

export async function checkBookingGeofences(
  bookingId: string,
  PartnersId: string,
  PartnersLat: number,
  PartnersLng: number,
  PartnersSpeed: number,
  customerLat: number,
  customerLng: number
): Promise<void> {
  try {
    const distanceKm = getDistance(PartnersLat, PartnersLng, customerLat, customerLng);

    // 1. Partners_NEARBY (Distance <= 500m i.e., 0.5 km)
    if (distanceKm <= 0.5) {
      // Check if we've already sent a Partners_NEARBY notification for this booking
      const { data: existingNotif, error: notifErr } = await supabaseAdmin
        .from('notifications')
        .select('id')
        .eq('user_id', await getCustomerUserId(bookingId))
        .eq('type', 'Partners_NEARBY')
        .contains('data', { booking_id: bookingId })
        .limit(1)
        .maybeSingle();

      if (!existingNotif && !notifErr) {
        const customerUserId = await getCustomerUserId(bookingId);
        if (customerUserId) {
          await dispatchNotification({
            userId: customerUserId,
            type: 'Partners_NEARBY',
            title: 'Partners is nearby!',
            body: 'Your Partners is less than 500 meters away and will arrive shortly.',
            data: { booking_id: bookingId, Partners_id: PartnersId },
          });
        }
      }
    }

    // 2. Partners_ARRIVED (Distance <= 100m i.e., 0.1 km AND speed < 5 km/h AND maintained for 60 seconds)
    if (distanceKm <= 0.1 && PartnersSpeed < 5.0) {
      // Check if we've already recorded an ARRIVED event in booking_tracking_events
      const { data: existingEvent, error: eventErr } = await supabaseAdmin
        .from('booking_tracking_events')
        .select('id')
        .eq('booking_id', bookingId)
        .eq('event_type', 'ARRIVED')
        .limit(1)
        .maybeSingle();

      if (!existingEvent && !eventErr) {
        // Retrieve location history for this Partners over the last 75 seconds to verify if maintained for 60 seconds
        const { data: history, error: historyErr } = await supabaseAdmin
          .from('Partners_location_history')
          .select('latitude, longitude, speed, created_at')
          .eq('Partners_id', PartnersId)
          .gte('created_at', new Date(Date.now() - 75 * 1000).toISOString())
          .order('created_at', { ascending: true });

        if (!historyErr && history && history.length > 1) {
          const oldestRecord = history[0];
          const newestRecord = history[history.length - 1];
          const timeSpanSec = (new Date(newestRecord.created_at).getTime() - new Date(oldestRecord.created_at).getTime()) / 1000;

          // If history spans at least 60 seconds, check if all records during this time satisfy the geofence rules
          if (timeSpanSec >= 60.0) {
            let allSatisfied = true;
            for (const record of history) {
              const recDist = getDistance(
                Number(record.latitude),
                Number(record.longitude),
                customerLat,
                customerLng
              );
              const recSpeed = Number(record.speed || 0);

              if (recDist > 0.1 || recSpeed >= 5.0) {
                allSatisfied = false;
                break;
              }
            }

            if (allSatisfied) {
              // Geofence condition met! Trigger events
              // a. Create tracking event
              await supabaseAdmin.from('booking_tracking_events').insert({
                booking_id: bookingId,
                Partners_id: PartnersId,
                latitude: PartnersLat,
                longitude: PartnersLng,
                event_type: 'ARRIVED',
              });

              // b. Notify customer
              const customerUserId = await getCustomerUserId(bookingId);
              if (customerUserId) {
                await dispatchNotification({
                  userId: customerUserId,
                  type: 'Partners_ARRIVED',
                  title: 'Partners Arrived',
                  body: 'Your Partners has arrived at your location. Please share the OTP code to start the service.',
                  data: { booking_id: bookingId, Partners_id: PartnersId },
                });
              }

              // c. Write audit log
              await logAuditAction({
                admin_id: PartnersId, // Partners acts as the target admin/agent logging this
                action: AuditAction.Partners_ARRIVED,
                target_type: 'booking',
                target_id: bookingId,
                metadata: { distance_km: distanceKm, speed: PartnersSpeed },
              });

              console.log(`[Geofence] Partners ${PartnersId} arrived at booking ${bookingId}`);
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('[GeofenceService] Error checking geofences:', error);
  }
}

async function getCustomerUserId(bookingId: string): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from('bookings')
      .select('customer_id')
      .eq('id', bookingId)
      .single();

    if (error || !data) return null;
    return data.customer_id;
  } catch {
    return null;
  }
}
