import { describe, expect, it } from 'vitest';
import { ROUTE_TABLE, SETTINGS_ROUTE } from '../../router/routes';
import { buildShellNavGroups, usesV30InventoryShell } from './V30InventoryShell';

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

  it('F11：主数据分组包含 masterdata-dedupe，与 ROUTE_TABLE 一致', () => {
    const groups = buildShellNavGroups([...ROUTE_TABLE, SETTINGS_ROUTE]);
    const masterdataGroup = groups.find((g) => g.key === 'companies');
    expect(masterdataGroup?.routes.map((r) => r.id)).toContain('masterdata-dedupe');
  });
});
