import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ACTION_KEYS, DOMAIN_KEYS } from './domains.js';
import { ScopeEntrySchema, ScopeMatrixSchema } from './authz.js';

/**
 * authz.ts 的域 / 动作枚举与 domains.ts 的唯一真源交叉断言。
 * 两份清单都是手写的（zod 要 tuple 字面量才能保留类型推断），这里锁死它们不能漂移。
 */
describe('权限 scope 词表 ↔ domains.ts', () => {
  const json = z.toJSONSchema(ScopeEntrySchema) as {
    properties?: {
      domain?: { enum?: string[] };
      actions?: { items?: { enum?: string[] } };
    };
  };

  it('ScopeEntrySchema.domain 与 DOMAIN_KEYS 完全一致', () => {
    expect(json.properties?.domain?.enum).toEqual([...DOMAIN_KEYS]);
  });

  it('ScopeEntrySchema.actions 与 ACTION_KEYS 完全一致', () => {
    expect(json.properties?.actions?.items?.enum).toEqual([...ACTION_KEYS]);
  });

  it('ScopeMatrixSchema 接受 domains.ts 的全部域 × 动作', () => {
    const matrix = DOMAIN_KEYS.map((domain) => ({ domain, actions: [...ACTION_KEYS] }));
    expect(ScopeMatrixSchema.parse(matrix)).toHaveLength(DOMAIN_KEYS.length);
  });
});
