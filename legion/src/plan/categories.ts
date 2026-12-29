/** The first list of categories. After the first start they live in the database and are edited on the dashboard. */
export interface Category {
  id: string;
  tier: 1 | 2 | 3 | 4;
  /** What is typed into Google Maps. */
  query: string;
}

/** Clusters every new Legion starts with. They switch nothing on; they only group. */
export const FIRST_CLUSTERS = [
  { id: 'everyday', name: 'Everyday mix', categories: ['banks', 'atms', 'supermarkets', 'gyms', 'bakeries', 'hotels'] },
  { id: 'health', name: 'Health', categories: ['hospitals', 'clinics', 'pharmacies', 'medical_laboratories', 'dentists'] },
  { id: 'travel', name: 'Travel', categories: ['hotels', 'restaurants', 'gas_stations', 'bus_stations', 'train_stations', 'atms'] },
];

/** Plans every new Legion starts with, next to the standard one. */
export const FIRST_PLANS = [
  { id: 'health', name: 'Health first', cluster: 'health', schedule: null },
  { id: 'everyday', name: 'Everyday places first', cluster: 'everyday', schedule: null },
  { id: 'travel', name: 'Travel first', cluster: 'travel', schedule: null },
  { id: 'night', name: 'Night shift', cluster: null, schedule: { days: [0, 1, 2, 3, 4, 5, 6], from: 22, to: 6 } },
];

/** The groups. In each town they are collected in this order, all of them before the next town starts. */
export const GROUPS: Record<Category['tier'], string> = {
  1: 'Essentials',
  2: 'Daily life',
  3: 'Regular services',
  4: 'Occasional',
};

const tier = (n: Category['tier'], queries: string[]): Category[] =>
  queries.map((query) => ({ id: query.replaceAll(' ', '_'), tier: n, query }));

/** Ordered by how often people need them. Overlapping terms are collapsed to one. */
export const CATEGORIES: readonly Category[] = [
  ...tier(1, ['hospitals', 'clinics', 'pharmacies', 'supermarkets', 'gas stations', 'banks', 'atms',
    'police stations', 'fire stations']),
  ...tier(2, ['restaurants', 'cafes', 'bakeries', 'schools', 'dentists', 'medical laboratories',
    'bus stations', 'train stations', 'post offices', 'places of worship']),
  ...tier(3, ['car repair', 'mobile phone repair', 'beauty salons', 'barber shops', 'gyms',
    'laundry services', 'plumbers', 'electricians', 'veterinary clinics', 'hardware stores']),
  ...tier(4, ['hotels', 'clothing stores', 'electronics stores', 'furniture stores', 'lawyers',
    'real estate agencies', 'parks', 'cinemas']),
];

/** Collected first, in this order. The rest follow by population. */
export const COUNTRY_ORDER: readonly string[] = [
  'Pakistan', 'United Arab Emirates', 'Saudi Arabia', 'United Kingdom', 'United States',
  'Canada', 'Australia', 'India',
];

