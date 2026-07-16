import { describe, expect, it } from 'vitest';
import sharp from 'sharp';

import { sanitizeSvg, sanitizeSvgDetailed } from '../../server/assets.js';

describe('sanitizeSvg', () => {
  it('canonicalizes safe fragment-only xlink references before Sharp parses the SVG', async () => {
    const safe = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><defs><rect id="shape" width="10" height="10"/></defs><use xlink:href="#shape"/></svg>',
    );

    expect(safe).toContain('href="#shape"');
    expect(safe).not.toMatch(/xlink|xmlns:xlink/i);
    await expect(sharp(Buffer.from(safe)).metadata()).resolves.toMatchObject({
      format: 'svg',
      width: 10,
      height: 10,
    });
  });

  it('removes executable and remote SVG content', () => {
    const safe = sanitizeSvg(
      '<svg><script>alert(1)</script><image href="https://evil.test/a.png"/><path onclick="x()" d="M0 0L1 1"/></svg>',
    );

    expect(safe).not.toMatch(/script|onclick|https:|evil\.test/i);
    expect(safe).toContain('<path');
  });

  it('keeps embedded raster data while removing remote images', () => {
    const safe = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><image id="embedded" href="data:image/png;base64,iVBORw0KGgo="/><image id="remote" href="https://evil.test/a.png"/></svg>',
    );

    expect(safe).toContain('id="embedded"');
    expect(safe).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(safe).not.toMatch(/remote|evil\.test|https:/i);
  });

  it('reports structured removal reasons without flagging a clean SVG', () => {
    const unsafe = sanitizeSvgDetailed(
      '<svg><script>x()</script><path onclick="x()" fill="url(https://evil.test/a)" d="M0 0"/></svg>',
    );
    expect(unsafe.removals.map((removal) => removal.code)).toEqual(expect.arrayContaining([
      'script', 'event-handler', 'remote-reference',
    ]));

    const clean = sanitizeSvgDetailed(
      '\n  <svg viewBox="0 0 10 10">\n    <path fill="#fff" d="M0 0L1 1"/>\n  </svg>\n',
    );
    expect(clean.removals).toEqual([]);
    expect(clean.svg).toContain('<path');
  });

  it('reports self-closing executable or foreign elements that are discarded', () => {
    const result = sanitizeSvgDetailed(
      '<svg><script/><style/><foreignObject/><rect width="1" height="1"/></svg>',
    );

    expect(result.removals.map((removal) => removal.code)).toEqual(expect.arrayContaining([
      'script', 'style', 'foreign-object',
    ]));
  });

  it('reports unsupported attributes that the allowlist removes', () => {
    const result = sanitizeSvgDetailed(
      '<svg viewBox="0 0 1 1"><rect data-private="secret" width="1" height="1"/></svg>',
    );

    expect(result.svg).not.toContain('data-private');
    expect(result.removals).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'unsupported-attribute', count: 1 }),
    ]));
  });
});
