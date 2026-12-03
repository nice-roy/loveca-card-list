import type { Card, ReferenceData } from '../app/data/schema';

type EnergyRow = { card_number: string; card_name: string; expansion_name: string; rare: string };
const series: Record<string, string> = {
  'PL!': 'muse', 'PL!S': 'aqours', 'PL!N': 'nijigasaki', 'PL!SP': 'liella', 'PL!HS': 'hasunosora',
};
const normalize = (name: string) => name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

export function energyCatalog(rows: EnergyRow[], references: ReferenceData) {
  const products = new Map(references.products.map(product => [product.label, product]));
  const members = new Map(references.members.map(member => [normalize(member.label), member]));
  const groups = new Map(references.groups.map(group => [normalize(group.label), group.id]));

  const cards: Card[] = rows.map(row => {
    let product = products.get(row.expansion_name);
    if (!product) {
      product = { id: 'energy-product:' + row.expansion_name, label: row.expansion_name };
      products.set(product.label, product);
    }
    const name = normalize(row.card_name);
    const listedMembers = [...new Set([name, ...name.split('&')])].flatMap(label => members.get(label) ?? []);
    const groupIds = new Set(listedMembers.flatMap(member => member.groupIds ?? [member.groupId]));
    const group = groups.get(name) ?? series[row.card_number.split('-')[0]];
    if (group) groupIds.add(group);
    return {
      id: 'loveca-card:' + row.card_number.toLowerCase(), cardType: 'energy',
      cardNumber: row.card_number, name: row.card_name, rarity: row.rare, productId: product.id,
      memberIds: listedMembers.map(member => member.id), groupIds: [...groupIds],
      image: { url: null, alt: null }, member: null, live: null, effectText: null, tags: [],
      officialUrl: 'https://llofficial-cardgame.com/cardlist/searchresults/?cardno=' + encodeURIComponent(row.card_number) + '&sort=no&view=text',
    };
  });
  return { cards, products: [...products.values()] };
}
