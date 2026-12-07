import { ROUTES } from '@qingdan/contracts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROUTE_TABLE } from '../../router/routes';
import {
  FLOW_DOCS,
  MAIN_DOC_ORDER,
  MAIN_FLOW,
  MAIN_LINKS,
  SIDE_FLOW,
  maturityOf,
} from './flow-map';

/**
 * 流程图的数据守卫（#141 验收第 1 条：不画未落地的流程）。
 *
 * 这里能自动盯住的只有「名字对不对」——节点指向的页面是否存在、operationId 是否真在
 * contracts 注册表里。至于「这条链到底通没通」是人工判断，写在 `gaps` 里，
 * 补完接口时记得把对应 gap 删掉（否则徽标会一直显示「缺动作」）。
 *
 * #563 补强：新增「跨层一致性」断言——`done` 里的 operationId 不只要在契约注册表里，
 * 还必须在 apps/api 的路由文件里有挂载；`gaps` 文案不允许出现「501」「契约里没有」这类
 * 一旦功能补上就会变成谎言的绝对断言。防止后端补完接口后前端文案还停在上一版。
 */

const CONTRACT_OPERATION_IDS = new Set(ROUTES.map((route) => route.operationId));
const ROUTE_IDS = new Set(ROUTE_TABLE.map((entry) => entry.id));

/** 从 apps/api 的 routes.ts 源码里抽出已挂载的 operationId 字面量。 */
const API_MOUNTED_IDS = new Set<string>();
for (const file of [
  'apps/api/src/modules/purchase/routes.ts',
  'apps/api/src/modules/processing/routes.ts',
  'apps/api/src/modules/sales/routes.ts',
  'apps/api/src/modules/settlement/routes.ts',
  'apps/api/src/modules/internal-trade/routes.ts',
  'apps/api/src/modules/inventory/routes.ts',
]) {
  try {
    const source = readFileSync(resolve(process.cwd(), '../../..', file), 'utf8');
    for (const match of source.matchAll(/'([a-z_]+\.[a-z_.]+)':\s*(?:async|\w)/g)) {
      if (match[1]) API_MOUNTED_IDS.add(match[1]);
    }
  } catch {
    // 测试只在 web 包里跑，路径按 monorepo 根解析；读不到就跳过（不误判为未挂载）。
  }
}

describe('节点与路由表对齐', () => {
  it('每个节点都指向路由表里真实存在的页面', () => {
    for (const node of FLOW_DOCS) {
      expect(ROUTE_IDS.has(node.routeId), `${node.code} ${node.name} → ${node.routeId}`).toBe(true);
    }
  });

  it('节点 id 与单据代号都不重复', () => {
    const ids = FLOW_DOCS.map((node) => node.id);
    const codes = FLOW_DOCS.map((node) => node.code);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('主线是 A → B → E → C，辅助是 N / R / S / I', () => {
    expect(MAIN_DOC_ORDER).toEqual(['A', 'B', 'E', 'C']);
    expect(SIDE_FLOW.map((node) => node.code)).toEqual(['N', 'R', 'S', 'I']);
  });

  it('三段连接首尾相接，已打通的段不再标 gap', () => {
    expect(MAIN_LINKS).toHaveLength(MAIN_FLOW.length - 1);
    MAIN_LINKS.forEach((link, index) => {
      expect(link.from).toBe(MAIN_FLOW[index]?.id);
      expect(link.to).toBe(MAIN_FLOW[index + 1]?.id);
    });
    // A→B / B→E 已在「完成」时自动打通（D5 / F3），不再有断点；E→C 自动生成。
    expect(MAIN_LINKS.every((link) => link.gap === undefined)).toBe(true);
  });
});

describe('接口名必须真实存在', () => {
  it('已通的 operationId 全部在 contracts 注册表里', () => {
    for (const node of FLOW_DOCS) {
      for (const operationId of node.done) {
        expect(
          CONTRACT_OPERATION_IDS.has(operationId),
          `${node.code} ${node.name} 写了不存在的接口 ${operationId}`,
        ).toBe(true);
      }
    }
  });

  it('「签名已登记、实现未接」的 operationId 也在注册表里，且不能同时算作已通', () => {
    for (const node of FLOW_DOCS) {
      for (const operationId of node.pendingOperationIds ?? []) {
        expect(
          CONTRACT_OPERATION_IDS.has(operationId),
          `${node.code} 的待接接口 ${operationId} 没有在 contracts 登记`,
        ).toBe(true);
        expect(node.done, `${operationId} 同时出现在 done 与 pendingOperationIds`).not.toContain(
          operationId,
        );
      }
    }
  });

  it('同一个接口不会挂到两个单据上', () => {
    const seen = new Map<string, string>();
    for (const node of FLOW_DOCS) {
      for (const operationId of node.done) {
        const owner = seen.get(operationId);
        expect(owner ?? node.code, `${operationId} 同时出现在 ${owner} 与 ${node.code}`).toBe(
          node.code,
        );
        seen.set(operationId, node.code);
      }
    }
  });
});

describe('跨层一致性（#563：不许文案说缺、代码其实有）', () => {
  it('已通的核心动作在 apps/api 路由里确实挂载', () => {
    // 只在能读到 apps/api 源码时断言（CI 全仓 checkout 一定能读到）。
    if (API_MOUNTED_IDS.size === 0) return;
    for (const node of FLOW_DOCS) {
      for (const operationId of node.done) {
        if (!operationId.includes('.')) continue;
        expect(
          API_MOUNTED_IDS.has(operationId),
          `${node.code} 标「已通」的 ${operationId} 在 apps/api 没有挂载 handler`,
        ).toBe(true);
      }
    }
  });

  it('gaps 文案不含「501」「契约里没有」这类会过期的绝对断言', () => {
    for (const node of FLOW_DOCS) {
      for (const gap of [...node.gaps, ...(node.limits ?? []), ...MAIN_LINKS.flatMap((l) => (l.gap ? [l.gap.detail] : []))]) {
        expect(gap, `${node.code} 的缺口文案含过期绝对断言：${gap}`).not.toMatch(
          /501|契约里没有这两个动作|目前没有/,
        );
      }
    }
  });
});

describe('成熟度由缺口派生', () => {
  it('E / C / I / A / B / N / S 自身接口齐全标「已通」，R 因无取消端点标「缺动作」', () => {
    const ready = FLOW_DOCS.filter((node) => maturityOf(node) === 'ready').map((node) => node.code);
    expect(ready).toEqual(['A', 'B', 'E', 'C', 'N', 'S', 'I']);
    expect(FLOW_DOCS.filter((node) => maturityOf(node) === 'partial').map((node) => node.code)).toEqual([
      'R',
    ]);
  });

  it('「有意不做」不算这张单自己的缺口', () => {
    const settlement = FLOW_DOCS.find((node) => node.code === 'C');
    // 没有创建端点是 D19 / D29 的设计取舍，写在 limits 里，不该把 C 标成「缺动作」。
    expect(settlement?.limits?.join()).toContain('没有创建端点');
    expect(settlement?.gaps).toEqual([]);
  });

  it('每个节点至少接通了一条接口，且缺口说明不是空话', () => {
    for (const node of FLOW_DOCS) {
      expect(node.done.length, `${node.code} 没有任何已通接口`).toBeGreaterThan(0);
      for (const gap of node.gaps) {
        expect(gap.length, `${node.code} 的缺口说明太短`).toBeGreaterThan(6);
      }
    }
  });
});
