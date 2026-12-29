/** Judges how each soldier is doing, and says what would help. */
import { dailyCapacity, hoursPerDay, type Schedule } from '../plan/schedule.ts';
import type { Host } from '../protocol.ts';
import { memoryShare, share } from './store.ts';

export type Verdict = 'good' | 'new' | 'spare' | 'lacking' | 'burdened' | 'resting';
export interface Advice {
  verdict: Verdict; title: string; detail: string; todo: string;
  /** What the button sends to the hub. Null with a button means the dashboard opens its own dialog. */
  action: Record<string, unknown> | null; button: string | null;
}

interface Soldier {
  name: string; egress: string; online: boolean; paused: boolean; lastSeen: Date | null; host: Host | null; schedule: Schedule | null; link: unknown;
  searches: number; dayDone: number; dayFailed: number;
  /** Good searches since the last failure. */
  sinceFailure: number; weekDone: number; weekAdded: number;
}
interface Ip { key: string; address: string | null; limit: number; used: number; blockedUntil: Date | null; yesterday: number | null }

const LIMITS = { memory: 80, swap: 50, disk: 85, failures: 0.2, enoughToJudge: 5, yesterday: 0.5, yield: 0.5 };
const names = (list: string[]) => new Intl.ListFormat('en').format(list);

export function advise(soldiers: Soldier[], ips: Ip[], fleet: Schedule | null, secondsPerSearch: number): Map<string, Advice> {
  const judge = (w: Soldier): Advice => {
    const say = (verdict: Verdict, title: string, detail: string, todo = '', button: string | null = null, action: Advice['action'] = null): Advice => ({ verdict, title, detail, todo, button, action });
    const restart = { action: 'worker-restart', name: w.name };
    const ip = ips.find((e) => e.key === w.egress);
    const h = w.host;
    if (!w.lastSeen) return say('new', 'has not reported yet', 'It is waiting for its first connection.');
    if (!w.online) return say('lacking', 'is offline', 'It stopped answering, so its searches went back to the others.', w.link ? 'Repair it, or check that the VPS is on.' : 'Check that the machine and its service are on.', w.link ? 'Repair' : null);
    if (h) {
      const [memory, swap, disk] = [memoryShare(h), share(h.swapUsedMb, h.swapTotalMb), share(h.diskUsedMb, h.diskTotalMb)];
      const heavy = [memory >= LIMITS.memory && `memory is ${memory}% full`, swap >= LIMITS.swap && `swap is ${swap}% full`, disk >= LIMITS.disk && `disk is ${disk}% full`].filter((x) => typeof x === 'string');
      if (heavy.length) {
        const text = names(heavy);
        return say('burdened', 'is overburdened', `Its ${text}.`, disk >= LIMITS.disk ? 'Free some disk space on that VPS.' : 'Restart it to free memory. If it comes back, give this VPS more memory.', disk >= LIMITS.disk && memory < LIMITS.memory ? null : 'Restart', disk >= LIMITS.disk && memory < LIMITS.memory ? null : restart);
      }
    }
    if (w.paused) return say('resting', 'is paused', 'It takes no searches until you resume it.', '', 'Resume', { action: 'worker', name: w.name, paused: false });
    if (ip?.blockedUntil) return say('resting', 'rests after a CAPTCHA', `Google blocked ${ip.address ?? 'its IP'}, so it waits a day and then works at half its limit.`);
    const tried = w.dayDone + w.dayFailed;
    const recovered = w.sinceFailure >= LIMITS.enoughToJudge;
    if (!recovered && tried >= LIMITS.enoughToJudge && w.dayFailed / tried >= LIMITS.failures) {
      return say('lacking', 'fails too often', `${w.dayFailed} of its last ${tried} tries went wrong in 24 hours.`, w.link ? 'Repair it, which installs everything again.' : 'Restart it.', w.link ? 'Repair' : 'Restart', w.link ? null : restart);
    }
    const hours = w.schedule ?? fleet;
    const comrades = soldiers.filter((x) => x.egress === w.egress && x !== w);
    if (ip && dailyCapacity(ip.limit, hours, secondsPerSearch) < ip.limit * 0.9 && !comrades.length) {
      return say('lacking', 'has too few hours', `${Math.round(hoursPerDay(hours) * 10) / 10} hours a day are not enough for its limit of ${ip.limit} searches.`, 'Give it longer hours.', 'Change hours');
    }
    if (ip && ip.yesterday !== null && ip.yesterday < ip.limit * LIMITS.yesterday) {
      return say('lacking', 'fell behind yesterday', `${ip.address ?? 'Its IP'} did ${ip.yesterday} of ${ip.limit} searches.`, 'It was probably offline for a while. The alerts tell when.');
    }
    if (comrades.length && ip) {
      const lead = [w, ...comrades].sort((a, b) => b.searches - a.searches || a.name.localeCompare(b.name))[0]!;
      if (lead !== w) return say('spare', 'is a spare', `It has the same IP as ${names(comrades.map((x) => x.name))} (${ip.address ?? 'not known yet'}), so they share ${ip.limit} searches a day.`, 'It takes over when one of them stops. A VPS with an IP of its own would add speed.');
    }
    if (w.searches < LIMITS.enoughToJudge) return say('new', 'is new', `${w.searches} searches so far, too few to judge.`);
    const others = soldiers.filter((x) => x !== w && x.weekDone >= LIMITS.enoughToJudge);
    const rate = w.weekDone ? w.weekAdded / w.weekDone : 0;
    const usual = others.reduce((n, x) => n + x.weekAdded, 0) / Math.max(1, others.reduce((n, x) => n + x.weekDone, 0));
    const found = `${Math.round(rate)} new places per search this week`;
    if (others.length && w.weekDone >= LIMITS.enoughToJudge && rate < usual * LIMITS.yield) {
      return say('good', 'does its work', `${found}, while the others find ${Math.round(usual)}. That depends on the towns it gets.`);
    }
    return say('good', 'is doing well', `${found}${w.dayFailed ? recovered ? `. It failed ${w.dayFailed === 1 ? 'once' : `${w.dayFailed} times`} earlier, and its last ${w.sinceFailure} searches all worked` : `, ${w.dayFailed} failed today` : ', nothing failed today'}.`);
  };
  return new Map(soldiers.map((w) => [w.name, judge(w)]));
}
