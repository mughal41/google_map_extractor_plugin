/** Call signs for new workers, handed out in this order. */
export const CALL_SIGNS: readonly string[] = [
  'Maverick', 'Viper', 'Ghost', 'Falcon', 'Titan', 'Raven', 'Spartan', 'Phoenix', 'Cobra', 'Wolf', 'Hawk', 'Blaze', 'Shadow', 'Ranger',
  'Hunter', 'Storm', 'Bishop', 'Saber', 'Panther', 'Echo', 'Nomad', 'Rogue', 'Scout', 'Trooper', 'Jaguar', 'Orion', 'Knight', 'Lancer',
  'Archer', 'Mustang', 'Raptor', 'Condor', 'Bandit', 'Drake', 'Sentinel', 'Vulcan', 'Comet', 'Onyx', 'Flint', 'Gunner',
];

/** Ranks by completed searches, highest first. */
const RANKS: readonly (readonly [number, string])[] = [
  [50_000, 'Commander'], [10_000, 'Captain'], [2_000, 'Lieutenant'], [500, 'Sergeant'], [100, 'Corporal'], [10, 'Private'], [0, 'Recruit'],
];

/** Every call sign nobody has yet. Once all are taken they come again with a number. */
export function freeCallSigns(taken: readonly string[]): string[] {
  const used = new Set(taken.map((name) => name.toLowerCase()));
  for (let round = 1; ; round += 1) {
    const free = CALL_SIGNS.map((name) => (round === 1 ? name : `${name}-${round}`)).filter((name) => !used.has(name.toLowerCase()));
    if (free.length) return free;
  }
}
export const nextCallSign = (taken: readonly string[]): string => freeCallSigns(taken)[0]!;

export function rankOf(searches: number): { rank: string; next: { rank: string; at: number } | null } {
  const i = RANKS.findIndex(([at]) => searches >= at);
  const above = RANKS[i - 1];
  return { rank: RANKS[i]![1], next: above ? { rank: above[1], at: above[0] } : null };
}
