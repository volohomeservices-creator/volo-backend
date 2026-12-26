import { z } from 'zod';
import { PHONE_REGEX, UUID_REGEX } from './zod-validator';

// ---------------------------------------------------------
// Authentication Schemas
// ---------------------------------------------------------

export const pinLoginSchema = z.object({
  phone: z.string().regex(PHONE_REGEX, 'Invalid Indian phone number format (+91XXXXXXXXXX)'),
  pin: z.string().min(4, 'PIN must be at least 4 digits').max(6, 'PIN must be at most 6 digits').regex(/^\d+$/, 'PIN must be numeric'),
  role: z.enum(['customer', 'worker']).optional().nullable(),
  recaptchaToken: z.string().optional().nullable()
});

export const preCheckSchema = z.object({
  phone: z.string().regex(PHONE_REGEX, 'Invalid Indian phone number format (+91XXXXXXXXXX)'),
  role: z.enum(['customer', 'worker']).optional().nullable(),
  email: z.string().email().optional().nullable(),
  deviceToken: z.string().optional().nullable(),
  recaptchaToken: z.string().optional().nullable()
});

export const setPinSchema = z.object({
  pin: z.string().min(4, 'PIN must be at least 4 digits').max(6, 'PIN must be at most 6 digits').regex(/^\d+$/, 'PIN must be numeric')
});

export const adminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8)
});

// ---------------------------------------------------------
// Customer Schemas
// ---------------------------------------------------------

export const customerProfileUpdateSchema = z.object({
  full_name: z.string().min(2).max(100).optional(),
  email: z.string().email().optional(),
  address: z.string().max(255).optional(),
  avatar_url: z.string().url().or(z.string().length(0)).optional(),
  city: z.string().max(100).optional().nullable().default('Bangalore'),
  state: z.string().max(100).optional().nullable().default('Karnataka'),
  pincode: z.string().max(20).optional().nullable().default('560001')
}).strict();

export const customerAddressSchema = z.object({
  label: z.string().min(1).max(50).optional().default('HOME'),
  address: z.string().min(1).max(1000),
  city: z.string().max(100).optional().nullable().default('Bangalore'),
  state: z.string().max(100).optional().nullable().default('Karnataka'),
  pincode: z.string().max(20).optional().nullable().default('560001'),
  latitude: z.union([z.number(), z.string().transform(v => parseFloat(v))]).optional().nullable(),
  longitude: z.union([z.number(), z.string().transform(v => parseFloat(v))]).optional().nullable(),
  is_default: z.boolean().optional(),
  place_id: z.string().optional().nullable(),
  formatted_address: z.string().optional().nullable()
});

// ---------------------------------------------------------
// Worker Schemas
// ---------------------------------------------------------

export const workerProfileUpdateSchema = z.object({
  full_name: z.string().max(100).optional(),
  email: z.string().email().optional(),
  avatar_url: z.string().url().or(z.string().length(0)).optional(),
  dob: z.string().optional(),
  address: z.string().max(255).optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(100).optional(),
  pincode: z.string().max(20).optional(),
  skills: z.array(z.string()).optional(),
  experience: z.number().min(0).max(50).optional(),
  languages: z.array(z.string()).optional(),
  bio: z.string().max(1000).optional()
}).strict();

export const workerLocationUpdateSchema = z.object({
  capturedAt: z.number().finite().optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  heading: z.preprocess(value => value === -1 ? undefined : value, z.number().min(0).max(360).optional()),
  accuracy: z.number().optional(),
  speed: z.number().optional(),
  deviceType: z.string().optional()
}).strict();

// ---------------------------------------------------------
// Booking Schemas
// ---------------------------------------------------------

export const bookingCreateSchema = z.object({
  service_item_id: z.string().min(1, 'service_item_id is required'),
  address_id: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  latitude: z.number().or(z.string().transform(Number)).optional().nullable(),
  longitude: z.number().or(z.string().transform(Number)).optional().nullable(),
  images: z.array(z.string()).optional().nullable(),
  scheduled_at: z.string().optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  promo_code: z.string().max(50).optional().nullable(),
  item_count: z.number().or(z.string().transform(Number)).optional().default(1),
  payment_mode: z.string().optional().default('COD')
});

export const bookingStatusUpdateSchema = z.object({
  materialCost: z.number().min(0).max(99999999.99).refine(
    value => /^\d+(?:\.\d{1,2})?$/.test(String(value)), 'Use up to two decimal places'
  ).optional(),
  status: z.string().min(1, 'status is required'),
  reason: z.string().max(500).optional().nullable(),
  otp: z.string().optional().nullable(),
  imageUrl: z.string().optional().nullable(),
  imageUrls: z.array(z.string().min(1)).max(10).optional().nullable()
});

// ---------------------------------------------------------
// SOS Schemas
// ---------------------------------------------------------

export const sosTriggerSchema = z.object({
  booking_id: z.string().regex(UUID_REGEX).optional().nullable(),
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable()
});
