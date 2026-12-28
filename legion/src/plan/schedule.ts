/** Working hours of a VPS, in the master's time zone. No schedule means day and night. */
import { z } from 'zod';

export const scheduleSchema = z.object({
  /** 0 is Sunday. */
  days: z.array(z.number().int().min(0).max(6)).min(1, 'Choose at least one day'),
  from: z.number().int().min(0).max(23),
  /** Up to 24. At or before `from` it means the next morning. */
  to: z.number().int().min(1).max(24),
});
export type Schedule = z.infer<typeof scheduleSchema>;

export const hoursPerDay = (s: Schedule | null): number => (s ? (s.to > s.from ? s.to - s.from : 24 - s.from + s.to) : 24);

export function isOpen(s: Schedule | null, at: Date): boolean {
  if (!s) return true;
  const hour = at.getHours();
  const day = at.getDay();
  if (s.to > s.from) return s.days.includes(day) && hour >= s.from && hour < s.to;
  return (s.days.includes(day) && hour >= s.from) || (s.days.includes((day + 6) % 7) && hour < s.to);
}

/** Seconds until work starts again. */
export function secondsUntilOpen(s: Schedule, now: Date): number {
  const at = new Date(now);
  at.setMinutes(0, 0, 0);
  for (let i = 0; i < 24 * 8 && !isOpen(s, at); i += 1) at.setHours(at.getHours() + 1);
  return Math.max(1, (at.getTime() - now.getTime()) / 1000);
}

/** Searches one IP can do on an average day: its limit, or less when its hours are too short for it. */
export const dailyCapacity = (limit: number, s: Schedule | null, secondsPerSearch: number): number =>
  Math.min(limit, (hoursPerDay(s) * 3600) / secondsPerSearch) * ((s?.days.length ?? 7) / 7);
