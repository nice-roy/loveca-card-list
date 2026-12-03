export const CARD_TYPE_STORAGE_KEY = 'loveca-card-list:card-type:v1';

export type CardTypeFilter = 'all' | 'member' | 'live' | 'energy';

export function normalizeCardTypeFilter(value: unknown): CardTypeFilter {
  return value === 'member' || value === 'live' || value === 'energy' ? value : 'all';
}
