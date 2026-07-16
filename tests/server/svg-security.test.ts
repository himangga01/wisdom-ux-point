import { describe, expect, it } from 'vitest';

import { sanitizeSvg } from '../../server/assets.js';

describe('sanitizeSvg', () => {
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
});
