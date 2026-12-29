import { describe, expect, it } from 'vitest';
import { BUSINESS_DOMAIN_KEYS, DEVELOPER_ONLY_DOMAIN_KEYS, ROUTES } from '@qingdan/contracts';
import { POSITIONS } from './seed.js';
import { developerScopes } from '../../modules/developer/accounts.js';
import {
  contractScopes,
  NOT_A_DOMAIN,
  OWNER_ONLY,
  pendingDecisions,
  uncoveredScopes,
} from './preset-coverage.js';

/**
 * 出厂预设的权限覆盖护栏（#414）。
 *
 * 这些用例守的是「以后还会漏」，不是「已经漏了一个」。
 * 每新增一个 action（比如 D94 的 `ship`），若只改了老板那一格，
 * 第一条用例会立刻红并指出是哪个 `domain.action`。
 */

const presets = POSITIONS.map((position) => ({
  presetKey: position.presetKey ?? '',
  name: position.name,
  permissions: position.permissions,
}));

describe('出厂预设的权限覆盖（#414 护栏）', () => {
  it('契约里每个 domain.action 都有人能做 —— 要么被某个非老板预设授予，要么显式声明「只给老板」', () => {
    const missing = uncoveredScopes(presets);

    // 失败时要看得懂是哪一格，不是一句「1 个用例失败」
    expect(missing.map((item) => item.scope)).toEqual([]);
  });

  it('OWNER_ONLY 与 NOT_A_DOMAIN 里不出现重复条目', () => {
    const all = [...OWNER_ONLY.map((entry) => entry.scope), ...NOT_A_DOMAIN.map((entry) => entry.scope)];
    const dupes = all.filter((scope, index) => all.indexOf(scope) !== index);
    expect(dupes).toEqual([]);
  });

  it('OWNER_ONLY 里每一条都真的只有一个预设持有（否则它是过时的）', () => {
    // 反向校验：如果某个 scope 已经被补给了别人，这条 OWNER_ONLY 就成了谎话，
    // 会让人误以为「这里只给老板」而不敢动。让它红，逼着删掉。
    const stale: string[] = [];
    for (const entry of OWNER_ONLY) {
      const holders = new Set<string>();
      for (const preset of presets) {
        const has = preset.permissions.some(
          ([domain, action]) => `${domain}.${action}` === entry.scope,
        );
        if (has) holders.add(preset.name);
      }
      // 老板 + 另一个预设 → 过时
      if (holders.size > 1) {
        stale.push(`${entry.scope} 已被 ${[...holders].join(' / ')} 持有`);
      }
    }
    expect(stale).toEqual([]);
  });

  it('OWNER_ONLY 的每一条都写清了理由（不是一句「老板专属」凑数）', () => {
    const weak = OWNER_ONLY.filter(
      (entry) => entry.reason.trim().length < 10,
    ).map((entry) => entry.scope);
    expect(weak).toEqual([]);
  });

  it('每个预设都至少持有一格 —— 空壳岗位等于「按钮全灰」', () => {
    const empty = presets
      .filter((preset) => preset.permissions.length === 0)
      .map((preset) => preset.name);
    expect(empty).toEqual([]);
  });

  it('契约里有端点但整块没人能做的组合数为零（不含待裁定的）', () => {
    // 与第一条同源，但把「待裁定」的那批单独数出来，方便一眼看到还剩多少没拍板。
    const granted = new Set<string>();
    for (const preset of presets) {
      if (preset.presetKey === 'owner') continue;
      for (const [domain, action] of preset.permissions) granted.add(`${domain}.${action}`);
    }
    const undecided = contractScopes().filter(
      (scope) => !granted.has(scope) && pendingDecisions().some((entry) => entry.scope === scope),
    );
    // 只断言「这些都在 OWNER_ONLY 里」，具体条数不锁死 —— 补一格就少一条，不该因此红。
    expect(undecided.every((scope) => OWNER_ONLY.some((entry) => entry.scope === scope))).toBe(true);
  });

  it('护栏本身能红：临时抽掉所有非老板预设的某一格授权，uncoveredScopes 必须报出来', () => {
    // 反向验证。没有这一条，前面几条「看起来通过」也可能是因为判据写错了。
    //
    // 注意要抽**所有**非老板预设 —— `purchase.ship` 现在同时被采购与纯仓管持有
    // （#402 补的），只抽一个的话另一个还在，不会只剩老板，护栏当然不报。
    const broken = presets.map((preset) =>
      preset.presetKey === 'owner'
        ? preset
        : {
            ...preset,
            permissions: preset.permissions.filter(
              ([domain, action]) => !(domain === 'purchase' && action === 'ship'),
            ),
          },
    );
    // 抽掉之后 purchase.ship 就只剩老板能做了 —— 而它不在 OWNER_ONLY 里
    // （历史上就是这一格漏过，PR #413 才补上），所以必须被报出来。
    expect(uncoveredScopes(broken).map((item) => item.scope)).toContain('purchase.ship');
  });

  it('护栏不吃空表：一个预设都不给时，所有非豁免组合都要报出来', () => {
    const missing = uncoveredScopes([], { ownerPresetKey: 'owner' });
    const expected = contractScopes().filter(
      (scope) =>
        !OWNER_ONLY.some((entry) => entry.scope === scope) &&
        !NOT_A_DOMAIN.some((entry) => entry.scope === scope),
    );
    expect(missing.map((item) => item.scope)).toEqual([...expected]);
    // 保底：这条用例自身不能因为契约变空而变成永真
    expect(expected.length).toBeGreaterThan(0);
  });

  it('每个端点都由其所属身份的授权体系覆盖，员工预设不替开发者授予权限', () => {
    // 业务域 = BUSINESS_DOMAIN_KEYS；员工预设只覆盖非开发者模块的业务端点。
    const businessDomains = new Set<string>(BUSINESS_DOMAIN_KEYS);
    const fromRoutes = new Set(
      ROUTES.filter((route) => route.module !== 'developer' && businessDomains.has(route.domain)).map(
        (route) => `${route.domain}.${route.action}`,
      ),
    );
    expect([...contractScopes()].sort()).toEqual([...fromRoutes].sort());
    // 非开发者模块不得出现开发者专属域（反过来也不让员工预设碰开发者域）。
    const employeeRouteDomains = new Set(
      ROUTES.filter((route) => route.module !== 'developer').map((route) => route.domain),
    );
    for (const domain of employeeRouteDomains) {
      expect((DEVELOPER_ONLY_DOMAIN_KEYS as readonly string[]).includes(domain)).toBe(false);
    }

    const consoleRoutes = ROUTES.filter(
      (route) => route.module === 'developer' && !route.publicAccess,
    );
    // 开发者路由只允许落在开发者专属域，历史 api_integration 名册端点除外。
    const allowedConsoleDomains = new Set<string>([
      ...DEVELOPER_ONLY_DOMAIN_KEYS,
      'api_integration',
    ]);
    expect(new Set(consoleRoutes.map((route) => route.domain))).toEqual(allowedConsoleDomains);

    // 全集对账：把所有可显式授予的独立字段置真，才覆盖 #600 的四个新域/动作。
    const grants = developerScopes({
      can_create: true,
      can_update: true,
      can_read_customer_accounts: true,
      can_create_customer_accounts: true,
      can_update_customer_accounts: true,
      can_create_tenants: true,
      can_update_tenants: true,
      can_read_developer_access: true,
      can_update_developer_access: true,
      can_read_employee_login: true,
      can_issue_employee_password: true,
      can_read_developer_overview: true,
      can_read_developer_audit: true,
    }).flatMap((entry) => entry.actions.map((action) => `${entry.domain}.${action}`));
    expect([...new Set(consoleRoutes.map((route) => `${route.domain}.${route.action}`))].sort()).toEqual(
      [...new Set([...grants, 'developer_business.read'])].sort(),
    );
    // #605 只由数据库单独指定的唯一账号获得；即使普通名册各列全真也不派生。
    expect(grants).not.toContain('developer_business.read');

    // 只给旧两项（api_integration read/create/update）时，不能派生出任何开发者专属域。
    const legacy = developerScopes({
      can_create: true,
      can_update: true,
      can_read_customer_accounts: false,
      can_create_customer_accounts: false,
      can_update_customer_accounts: false,
      can_create_tenants: false,
      can_update_tenants: false,
      can_read_developer_access: false,
      can_update_developer_access: false,
      can_read_employee_login: false,
      can_issue_employee_password: false,
      can_read_developer_overview: false,
      can_read_developer_audit: false,
    });
    expect([...new Set(legacy.map((entry) => entry.domain))]).toEqual(['api_integration']);
  });
});
