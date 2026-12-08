import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACTION_WORDS,
  DENY_REASON_MESSAGES,
  DOMAIN_WORDS,
  describeDeny,
  hasFullScope,
} from './domain-words';

/**
 * 词表与文案的守护测试：
 * - 与契约 `packages/contracts/src/domains.ts` 的数量/键序对齐（文本级对账，web 不引包）；
 * - 403 的四种 details.reason 必须都有人话文案（#6 验收）。
 */

const CONTRACT_PATH = fileURLToPath(
  new URL('../../../../../packages/contracts/src/domains.ts', import.meta.url),
);

function contractKeys(source: string, objectName: string): string[] {
  const start = source.indexOf(`export const ${objectName} = {`);
  expect(start, `contracts 里应存在 ${objectName}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('} as const', start);
  const block = source.slice(start, end);
  return [...block.matchAll(/^\s{2}([a-z_]+):/gm)].map((m) => m[1]!);
}

/** 字符串数组常量（如 DEVELOPER_ONLY_DOMAIN_KEYS）按出现顺序取键。 */
function contractArrayKeys(source: string, name: string): string[] {
  const start = source.indexOf(`export const ${name} = [`);
  expect(start, `contracts 里应存在 ${name}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('] as const', start);
  const block = source.slice(start, end);
  return [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}

describe('domain-words（页面本地词表）', () => {
  it('员工可选功能域与 BUSINESS_DOMAIN_KEYS 完整同序，开发者专属域除外', () => {
    const source = readFileSync(CONTRACT_PATH, 'utf8');
    const allDomains = contractKeys(source, 'DOMAINS');
    const developerOnly = contractArrayKeys(source, 'DEVELOPER_ONLY_DOMAIN_KEYS');
    const businessDomains = allDomains.filter((domain) => !developerOnly.includes(domain));

    // 全局词表确实含开发者专属域（它存在，只是不属于租户员工授权面）。
    expect(allDomains).toContain('developer_customer_accounts');
    expect(developerOnly).toContain('developer_customer_accounts');

    // 员工页面词表 = 业务域全集且同序（不是子集、不是 25/26 拍脑袋）。
    expect(DOMAIN_WORDS.map((w) => w.key)).toEqual(businessDomains);
    expect(DOMAIN_WORDS.map((w) => w.key)).not.toContain('developer_customer_accounts');
  });

  it('动作与 contracts/domains.ts 完全一致（键 + 数量）', () => {
    const contractActions = contractKeys(readFileSync(CONTRACT_PATH, 'utf8'), 'ACTIONS');
    expect(ACTION_WORDS.map((w) => w.key)).toEqual(contractActions);
  });

  it('403 的四种 details.reason 都有对应文案（#6 验收）', () => {
    for (const reason of [
      'TARGET_IS_OWNER',
      'TARGET_IS_MANAGER',
      'TARGET_IS_FINANCE',
      'SELF_ESCALATION_DENIED',
    ]) {
      const text = DENY_REASON_MESSAGES[reason];
      expect(text, `${reason} 应有文案`).toBeTruthy();
      expect(text!.length).toBeGreaterThan(6);
    }
  });

  it('describeDeny：reason 优先；denied 列表拼接领域·动作；兜底文案', () => {
    expect(describeDeny({ reason: 'SELF_ESCALATION_DENIED' })).toContain('自我提权');
    expect(describeDeny({ denied: [{ domain: 'sales', action: 'approve' }] })).toBe(
      '以下授权超出你自己的权限范围，已被拒绝：E 销售单·审。',
    );
    expect(describeDeny({})).toContain('403');
    expect(describeDeny(null)).toContain('403');
  });

  it('hasFullScope：全量（老板）为 true，缺一个动作即为 false', () => {
    const full = DOMAIN_WORDS.map((d) => ({
      domain: d.key,
      actions: ACTION_WORDS.map((a) => a.key),
    }));
    expect(hasFullScope(full)).toBe(true);

    const almost = full.map((entry) =>
      entry.domain === 'company'
        ? { domain: entry.domain, actions: entry.actions.filter((a) => a !== 'create') }
        : entry,
    );
    expect(hasFullScope(almost)).toBe(false);
  });
});
