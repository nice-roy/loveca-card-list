import { expect, test } from '@playwright/test';
import cards from '../app/data/cards.json' with { type: 'json' };

test('限られた収録商品の候補だけで画像の順位を計算する', async ({ page }) => {
  await page.goto('/');
  const ids = [cards[0].id, cards.find(card => card.productId !== cards[0].productId)!.id];
  const results = await page.evaluate(async ids => {
    const modulePath = '/camera-engine/src/multi-engine.mjs';
    const { createMultiEngine } = await import(modulePath);
    const engine = createMultiEngine();
    const photo = document.createElement('canvas');
    photo.width = 160;
    photo.height = 220;
    const ctx = photo.getContext('2d')!;
    for (let y = 0; y < photo.height; y += 6) {
      for (let x = 0; x < photo.width; x += 6) {
        ctx.fillStyle = 'hsl(' + (x * 31 + y * 7) % 360 + ',70%,50%)';
        ctx.fillRect(x, y, 6, 6);
      }
    }
    const region = { id: '1', x: 0, y: 0, width: photo.width, height: photo.height };
    try {
      await engine.initialize();
      const scopes = [[ids[0]], ids, []];
      const results: string[][] = [];
      for (const scope of scopes) {
        const { regions } = await engine.recognizeRegions(photo, [region], { allowedCardIds: new Set(scope) });
        results.push(regions[0].candidates.map((c: {cardId: string}) => c.cardId).sort());
      }
      return results;
    } finally {
      await engine.dispose();
    }
  }, ids);
  expect(results).toEqual([[ids[0]], [...ids].sort(), []]);
});
