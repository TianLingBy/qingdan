import { describe, expect, it } from 'vitest';
import { usesV30InventoryShell } from './V30InventoryShell';

describe('库存三页专用外壳白名单', () => {
  it.each(['/inventory', '/inventory-flows', '/stocktakes'])(
    '%s 使用 v3.0 外壳',
    (path) => {
      expect(usesV30InventoryShell(path)).toBe(true);
    },
  );

  it.each(['/reversals', '/products', '/workbench'])(
    '%s 继续使用原外壳',
    (path) => {
      expect(usesV30InventoryShell(path)).toBe(false);
    },
  );
});
