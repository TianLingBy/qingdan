import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  describeWriteError,
  isStaleVersionError,
  recoverFromStaleVersion,
  staleActionRetryText,
  staleUnrecoveredText,
  staleVersionConflictText,
  staleVersionMergedText,
} from './write-error';

/**
 * 写失败口径（单据五页共用）。
 *
 * 这里锁三条规矩：
 * - 只有「按旧版本写」才算 stale（409 VERSION_CONFLICT / 428），别把 409 的幂等冲突也算进来；
 * - 已知码给人话，未知码保留服务端 message + code（便于贴给后端定位）；
 * - 取不到最新单据时返回 null，**不要冒泡异常**——报错叠加会让用户更懵。
 */
const apiError = (status: number, code: string, message = '服务端原文') =>
  new ApiError({ status, code, message });

describe('isStaleVersionError', () => {
  it('409 VERSION_CONFLICT 与 428 都算页面数据过期', () => {
    expect(isStaleVersionError(apiError(409, 'VERSION_CONFLICT'))).toBe(true);
    expect(isStaleVersionError(apiError(428, 'PRECONDITION_REQUIRED'))).toBe(true);
  });

  it('409 的幂等冲突不是版本问题', () => {
    expect(isStaleVersionError(apiError(409, 'IDEMPOTENCY_CONFLICT'))).toBe(false);
  });

  it('非 ApiError（网络中断 / 前端自己 throw）不算', () => {
    expect(isStaleVersionError(new Error('fetch failed'))).toBe(false);
    expect(isStaleVersionError(null)).toBe(false);
  });
});

describe('describeWriteError', () => {
  it('版本冲突给人话，提示重新读取而不是让用户干瞪眼', () => {
    expect(describeWriteError(apiError(409, 'VERSION_CONFLICT'))).toContain('已被别人改过');
  });

  it('缺版本头、无权限、未实现各有自己的话术', () => {
    expect(describeWriteError(apiError(428, 'PRECONDITION_REQUIRED'))).toContain('页面数据已过期');
    expect(describeWriteError(apiError(403, 'FORBIDDEN'))).toContain('没有该操作权限');
    expect(describeWriteError(apiError(501, 'NOT_IMPLEMENTED'))).toContain('501');
  });

  it('未知码保留服务端 message 与 code', () => {
    expect(describeWriteError(apiError(422, 'VALIDATION_FAILED', '数量必须大于 0'))).toBe(
      '数量必须大于 0（VALIDATION_FAILED）',
    );
  });

  it.each([
    'Cookie 认证的非安全请求必须携带同源 Origin 或 Referer',
    'Cookie 认证的非安全请求来源与本站不同源',
  ])('来源校验 403（%s）给统一可操作提示，不回显原文、地址、手机号或凭据', (message) => {
    const text = describeWriteError(apiError(403, 'FORBIDDEN', message));
    expect(text).toContain('请求来源未通过校验');
    expect(text).toContain('使用正式 HTTPS 入口');
    expect(text).toContain('联系维护人员');
    expect(text).not.toContain(message);
    expect(text).not.toContain('老板');
    expect(text).not.toContain('没有该操作权限');
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/1[0-9]{10}/);
    expect(text).not.toMatch(/token|password|secret/i);
  });

  it('未知 403 不冒充来源校验失败', () => {
    const text = describeWriteError(apiError(403, 'FORBIDDEN', '未知拒绝'));
    expect(text).not.toContain('请求来源未通过校验');
  });

  it('非 ApiError 用自身 message，空 message 用兜底文案', () => {
    expect(describeWriteError(new Error('网络中断'))).toBe('网络中断');
    expect(describeWriteError(new Error(''))).toBe('操作失败，请稍后重试');
    expect(describeWriteError(undefined)).toBe('操作失败，请稍后重试');
  });
});

describe('recoverFromStaleVersion', () => {
  const detail = { id: 'o1', version: 7 };

  it('版本冲突 + 有单据 id → 取回最新版本', async () => {
    const load = vi.fn().mockResolvedValue(detail);
    await expect(
      recoverFromStaleVersion(apiError(409, 'VERSION_CONFLICT'), 'o1', load),
    ).resolves.toEqual(detail);
    expect(load).toHaveBeenCalledWith('o1');
  });

  it('不是版本冲突 → 不去打请求（避免无谓流量）', async () => {
    const load = vi.fn().mockResolvedValue(detail);
    await expect(recoverFromStaleVersion(apiError(403, 'FORBIDDEN'), 'o1', load)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('没有单据 id（新建流程）→ 不处理', async () => {
    const load = vi.fn().mockResolvedValue(detail);
    await expect(
      recoverFromStaleVersion(apiError(409, 'VERSION_CONFLICT'), null, load),
    ).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('取最新也失败 → 返回 null，不把二次错误抛出去', async () => {
    const load = vi.fn().mockRejectedValue(new Error('又是 403'));
    await expect(
      recoverFromStaleVersion(apiError(409, 'VERSION_CONFLICT'), 'o1', load),
    ).resolves.toBeNull();
  });
});

describe('staleVersionConflictText / staleVersionMergedText', () => {
  it('冲突提示明确「尚未采用最新版本」，禁止把旧草稿自动当新版本保存', () => {
    const text = staleVersionConflictText(8);
    expect(text).toContain('v8');
    expect(text).toContain('草稿仍保留');
    expect(text).toContain('尚未采用最新版本');
    expect(text).toContain('重新读取最新版本');
    expect(text).toContain('明确选择');
    expect(text).not.toContain('已同步到最新版本');
  });

  it('明确合并后的提示只说明已基于最新版本保留草稿，不声称已提交', () => {
    const text = staleVersionMergedText(9);
    expect(text).toContain('v9');
    expect(text).toContain('保留草稿');
    expect(text).toContain('再次点击保存');
    expect(text).not.toContain('已保存');
  });
});

describe('staleActionRetryText', () => {
  it('取消 / 完成用不同动词，且不说「内容还在」（没有表单内容要保留）', () => {
    const cancel = staleActionRetryText(12, '取消');
    expect(cancel).toContain('v12');
    expect(cancel).toContain('「取消」');
    expect(cancel).not.toContain('你填的内容还在');
    expect(staleActionRetryText(3, '完成')).toContain('「完成」');
  });

  it('明确「核对当前状态」——状态可能已被别人改掉（如已取消），不能盲目重提', () => {
    expect(staleActionRetryText(5, '取消')).toContain('核对单据当前状态');
  });
});

describe('staleUnrecoveredText', () => {
  it('自愈失败也要有一句话：不刷新页面、不重新保存就不是死的', () => {
    const text = staleUnrecoveredText();
    expect(text).toContain('没能读取到最新版本');
    // 必须给出下一步动作，否则用户还是卡在原地
    expect(text).toContain('刷新页面');
  });

  it('不冒称「已同步」——同步失败时不能说自己成功了', () => {
    expect(staleUnrecoveredText()).not.toContain('已同步到最新版本');
  });
});
