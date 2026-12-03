export type CardType = 'member' | 'live' | 'energy';
export type SortKey =
  | 'cardNumberAsc'
  | 'cardNumberDesc'
  | 'nameAsc'
  | 'nameDesc'
  | 'productAsc'
  | 'costAsc'
  | 'costDesc'
  | 'scoreAsc'
  | 'scoreDesc';

export type HeartValue = { color: string | null; count: number };
export type PurchaseLink = { shopId: string; label: string; url: string };

export type Card = {
  id: string;
  cardNumber: string;
  name: string;
  cardType: CardType;
  groupIds: string[];
  memberIds: string[];
  productId: string;
  rarity: string | null;
  image: { url: string | null; alt: string | null };
  officialUrl: string | null;
  effectText: string | null;
  tags: string[];
  purchaseLinks?: PurchaseLink[];
  member: {
    cost: number | null;
    hearts: HeartValue[];
    bladeHearts: HeartValue[];
    yell: { count: number | null };
  } | null;
  live: {
    requiredHearts: HeartValue[];
    score: number | null;
    bladeHearts?: HeartValue[];
    specialHeart?: 'draw' | 'score' | null;
  } | null;
};

type ReferenceItem = { id: string; label: string };
export type ReferenceData = {
  schemaVersion: number;
  cardTypes: ReferenceItem[];
  groups: (ReferenceItem & { enabled: boolean })[];
  heartColors: ReferenceItem[];
  members: (ReferenceItem & { groupId: string; groupIds?: string[] })[];
  products: ReferenceItem[];
};
