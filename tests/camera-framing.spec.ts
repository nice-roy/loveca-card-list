import { expect, test } from '@playwright/test';

const portrait = { width: 900, height: 1500 };

for (const source of ['camera', 'file'] as const) {
  test.describe(source, () => {
    const touch = source === 'file';
    test.use({ hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 } });

    test('縦長の写真全体を見ながら3×3の枠を選び、9番を修正できる', async ({ page }) => {
      if (!touch) {
        await page.addInitScript(({ width, height }) => {
          const camera = document.createElement('canvas');
          camera.width = width;
          camera.height = height;
          navigator.mediaDevices.getUserMedia = async () => {
            const stream = camera.captureStream(10);
            const paint = () => {
              if (!stream.active) return;
              camera.getContext('2d')!.fillRect(0, 0, width, height);
              requestAnimationFrame(paint);
            };
            paint();
            return stream;
          };
        }, portrait);
      }
      await page.goto('/camera/');
      const dialog = page.getByRole('dialog');
      const count = dialog.getByLabel('撮る枚数');
      await expect(count).toHaveValue('6');
      if (touch) {
        const { width, height } = portrait;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="gray"/></svg>`;
        await dialog.getByLabel('保存した写真を選ぶ').setInputFiles({
          name: 'portrait.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(svg),
        });
      } else {
        await dialog.getByRole('button', { name: 'カメラで撮る' }).click();
        await expect.poll(() => dialog.locator('video').evaluate(video => (video as HTMLVideoElement).videoHeight)).toBe(portrait.height);
        await dialog.getByRole('button', { name: 'この写真を使う' }).click();
      }
      const overlay = dialog.getByRole('img', { name: 'カードの範囲' });
      await expect(overlay).toHaveAttribute('viewBox', '0 0 900 1500');
      await page.setViewportSize(touch ? { width: 375, height: 667 } : { width: 1280, height: 695 });
      await overlay.scrollIntoViewIfNeeded();
      await expect(overlay).toBeInViewport({ ratio: 0.99 });

      const image = (await dialog.locator('.cam-photo canvas').boundingBox())!;
      const bounds = (await overlay.boundingBox())!;
      expect(Math.abs(image.width / image.height - portrait.width / portrait.height)).toBeLessThan(0.005);
      for (const edge of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(image[edge] - bounds[edge])).toBeLessThan(1);
      }
      async function mark(x: number, y: number) {
        const position = { x: bounds.width * x, y: bounds.height * y };
        if (touch) await overlay.tap({ position });
        else await overlay.click({ position });
      }
      await mark(0.05, 0.05);
      await mark(0.95, 0.95);
      const cells = overlay.locator('g rect');
      await expect(cells).toHaveCount(6);
      const outerBounds = () => cells.evaluateAll(rects => {
        const boxes = rects.map(r => (r as SVGGraphicsElement).getBBox());
        return [Math.min(...boxes.map(b => b.x)), Math.min(...boxes.map(b => b.y)),
          Math.max(...boxes.map(b => b.x + b.width)), Math.max(...boxes.map(b => b.y + b.height))];
      });
      const sixBounds = await outerBounds();
      await count.selectOption('9');
      await expect(dialog.getByRole('combobox', { name: '並べ方', exact: true }).locator('option:checked')).toHaveText('横3枚 × 縦3段');
      await expect(cells).toHaveCount(9);
      const nineBounds = await outerBounds();
      nineBounds.forEach((value, i) => expect(value).toBeCloseTo(sixBounds[i], 3));
      await expect(overlay.locator('g text')).toHaveText(['1','2','3','4','5','6','7','8','9']);
      // Compare in the original photo's coordinates, independently of CSS scaling.
      const ninth = cells.nth(8);
      for (const [attr, expected] of [['x', portrait.width * 0.65], ['y', portrait.height * 0.65]] as const) {
        expect(Math.abs(Number(await ninth.getAttribute(attr)) - expected)).toBeLessThan(12);
      }
      const unchanged = await cells.evaluateAll(rects => rects.slice(0, 8).map(r => r.outerHTML));
      if (touch) await ninth.tap();
      else await ninth.click();
      await expect(dialog.getByRole('button', { name: '9番の枠を直す' })).toHaveAttribute('aria-pressed','true');
      await mark(0.68, 0.68);
      await mark(0.98, 0.98);
      expect(Math.abs(Number(await ninth.getAttribute('y')) - portrait.height * 0.68)).toBeLessThan(12);
      expect(await cells.evaluateAll(rects => rects.slice(0, 8).map(r => r.outerHTML))).toEqual(unchanged);
      await expect(dialog.getByRole('button', { name: '9枚を照合' })).toBeEnabled();
    });
  });
}
