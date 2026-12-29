/** Messages between workers and the hub. Both sides validate against these. */
import { z } from 'zod';

export const placeSchema = z.object({
  placeId: z.string().regex(/^ChI[\w-]{10,}$/),
  cid: z.string().nullable(),
  name: z.string().min(1).max(500),
  categories: z.array(z.string()),
  address: z.string().nullable(),
  street: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
  countryCode: z.string().nullable(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  rating: z.number().min(0).max(5).nullable(),
  reviewCount: z.number().int().nonnegative().nullable(),
  hours: z.record(z.string(), z.array(z.string())).nullable(),
  timezone: z.string().nullable(),
  imageUrl: z.string().nullable(),
  amenities: z.record(z.string(), z.array(z.string())).nullable(),
  closed: z.enum(['temporarily', 'permanently']).nullable(),
  /** Read from the list on screen, which shows less than a full reply. */
  brief: z.literal(true).optional(),
  /** Only what this kind of place has. Empty parts are left out. */
  extra: z.object({
    services: z.array(z.string()).optional(),
    /** Hours of one service, such as delivery. */
    otherHours: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional(),
    price: z.string().max(60).optional(),
    photos: z.array(z.url({ protocol: /^https$/ })).max(8).optional(),
    photoCount: z.number().int().optional(),
    /** A line from a review that Google puts forward. */
    quote: z.string().max(400).optional(),
    /** True when Google offers the profile to its owner, so nobody looks after it. */
    unclaimed: z.boolean().optional(),
    /** How busy each hour is, 0 to 100, by day. */
    busy: z.record(z.string(), z.array(z.number()).length(24)).optional(),
  }).nullable().default(null),
});
export type Place = z.infer<typeof placeSchema>;

export const jobSchema = z.object({
  id: z.number().int(),
  leaseToken: z.string(),
  category: z.string(),
  query: z.string(),
  city: z.string(),
  country: z.string(),
  tile: z.object({ z: z.number(), x: z.number(), y: z.number() }),
});
export type Job = z.infer<typeof jobSchema>;

/** What a machine says about its own health. Zero for a total means it has none, such as no swap. */
export const hostSchema = z.object({
  load: z.number(),
  memoryUsedMb: z.number(), memoryTotalMb: z.number(),
  /** The Legion service alone, and the most systemd lets it use. */
  serviceUsedMb: z.number().nullable(), serviceLimitMb: z.number().nullable(),
  swapUsedMb: z.number(), swapTotalMb: z.number(),
  diskUsedMb: z.number(), diskTotalMb: z.number(),
  lastCleanupAt: z.iso.datetime().nullable(),
  lastMemoryKillAt: z.iso.datetime().nullable(),
  /** Where the internet sees this machine. */
  network: z.object({ ip: z.string().max(45), country: z.string().max(2) }).nullable().default(null),
});
export type Host = z.infer<typeof hostSchema>;

export const claimResponseSchema = z.object({
  job: jobSchema.nullable(),
  waitSeconds: z.number(),
  reason: z.string().nullable(),
  /** The hub wants the worker to exit, so that systemd starts a fresh one. */
  restart: z.boolean().default(false),
});
export type ClaimResponse = z.infer<typeof claimResponseSchema>;
export const claimSchema = z.object({ host: hostSchema });

const lease = { jobId: z.number().int(), leaseToken: z.uuid() };

export const heartbeatSchema = z.object({ ...lease, host: hostSchema });
export const completeSchema = z.object({
  ...lease,
  pages: z.number().int().nonnegative(),
  saturated: z.boolean(),
  places: z.array(placeSchema).max(500),
});
export type Completion = z.infer<typeof completeSchema>;

export const FAIL_CODES = ['BLOCKED', 'CONSENT_REQUIRED', 'PARSER_DRIFT', 'TIMEOUT', 'BROWSER_ERROR', 'SHUTDOWN'] as const;
export type FailCode = (typeof FAIL_CODES)[number];
export const failSchema = z.object({ ...lease, code: z.enum(FAIL_CODES), message: z.string().max(1000) });
export type Failure = z.infer<typeof failSchema>;
