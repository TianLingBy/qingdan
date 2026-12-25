import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScopeMatrix } from '@qingdan/contracts';
import {
  normalizeStrongEtag,
  readPermissionOverrides,
  updatePermissionOverrides,
  type EmployeeSummary,
  type MeResult,
  type PermissionOverrideEntry,
  type PermissionOverridesSnapshot,
  type PositionSummary,
  type DryRunResult,
} from '../../api/platform';
import { ApiError } from '../../api/client';
import { allows } from '../../lib/access';
import {
  REQUEST_ORIGIN_REJECTION_MESSAGE,
  isRequestOriginRejection,
} from '../../lib/write-error';
import { ACTION_WORDS, DOMAIN_WORDS, describeDeny, hasFullScope } from './domain-words';

/**
 * 员工个人权限覆盖面板（#6，唯一真接口联调部分）。
 *
 * - 「岗位基线」列：来自该员工各岗位的权限模板（`GET /positions`，已上线）；
 * - 「个人覆盖」：服务端才是真源——打开面板与保存成功后都走
 *   `GET /employees/{id}/permissions` 重读（#566）；无覆盖显示「暂无覆盖」；
 * - 可勾选项 = 当前登录人自己的生效权限（`GET /auth/me` 的 scope）；老板全量可选；
 * - 读/写权限独立：`permission.read` 才能读回（无 read 显示明确错误，不伪装成空覆盖）；
 *   `permission.update` 才能勾选/预览/保存，只有 read 时为只读查看；只有 update 时保留写入语义；
 * - 提交走真 `PATCH /employees/{id}/permissions`：先「预览」（dryRun=true）再「保存」；
 * - 403 的 reason 逐一翻译成人话（domain-words.ts DENY_REASON_MESSAGES）；
 * - 读/写请求按员工隔离（Abort + 请求序号）：切换员工或面板关闭后，旧请求晚到直接丢弃；
 * - 保存 409（版本冲突）会重读服务端最新值并保留冲突提示，不假装成功。
 */

interface OverridePanelProps {
  readonly employee: EmployeeSummary;
  readonly me: MeResult;
  readonly positions: readonly PositionSummary[] | null;
  readonly positionsUnavailable: boolean;
  readonly onClose: () => void;
}

/** 勾选状态键：`domain.action`。 */
function entryKey(domain: string, action: string): string {
  return `${domain}.${action}`;
}

/**
 * 把 dryRun 结果翻成界面提示 —— **纯函数，单测直接锁**。
 *
 * 这是 2026-12-05 修的那个 bug 的核心：服务端 dryRun 不抛错，
 * 越权 / 版本冲突收进 `200 + {valid:false, errors}`。只要不读 `valid`，
 * 就会把「被拒绝」显示成「预览通过」——权限界面上最危险的假成功。
 */
export function describeDryRunResult(result: DryRunResult): {
  readonly kind: 'ok' | 'error';
  readonly text: string;
} {
  if (!result.valid) {
    const detail = result.errors.map((e) => e.message).join('；');
    return {
      kind: 'error',
      text: `预览未通过：${detail || '服务端拒绝，详见审计'}`,
    };
  }
  return {
    kind: 'ok',
    text: `预览通过：${result.changes.length} 项变更可提交（未落库）。`,
  };
}

/** 已落库个人覆盖的展示文案：无覆盖明确显示「暂无覆盖」，有覆盖带加/减。 */
export function formatOverrideEntries(entries: readonly PermissionOverrideEntry[]): string {
  if (entries.length === 0) return '暂无覆盖';
  return entries
    .map((entry) => {
      const domain = DOMAIN_WORDS.find((w) => w.key === entry.domain)?.label ?? entry.domain;
      const action = ACTION_WORDS.find((w) => w.key === entry.action)?.label ?? entry.action;
      return `${domain}·${action}${entry.granted ? ' 加' : ' 减'}`;
    })
    .join('、');
}

/** 读取个人覆盖失败的人话提示（401 未登录 / 403 缺 permission.read / 404 跨户或不存在 / 网络）。 */
export function describeOverridesReadError(error: unknown): string {
  if (error instanceof ApiError) {
    if (isRequestOriginRejection(error)) {
      return `读取个人覆盖失败：${REQUEST_ORIGIN_REJECTION_MESSAGE}`;
    }
    if (error.status === 401) {
      return '登录已失效（401），请重新登录后再读取个人权限覆盖。';
    }
    if (error.status === 403) {
      return '缺少 permission.read 权限（403），无法读取已配置的个人覆盖。';
    }
    if (error.status === 404) {
      return '员工不存在或不属于当前租户（404），无法读取个人权限覆盖。';
    }
    if (error.status === 0 || error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') {
      return `读取个人覆盖失败：${error.message}（${error.code}），请检查网络后重试。`;
    }
    return `读取个人覆盖失败：${error.message}（${error.code}）`;
  }
  return '读取个人覆盖失败，请稍后重试。';
}

/** 保存个人覆盖失败的人话提示（401 / 403 / 404 / 409 / 422 / 网络都不假成功）。 */
export function describeOverrideSaveError(error: unknown): string {
  if (error instanceof ApiError) {
    if (isRequestOriginRejection(error)) {
      return `保存失败：${REQUEST_ORIGIN_REJECTION_MESSAGE}`;
    }
    if (error.status === 401) {
      return '登录已失效（401），保存未生效，请重新登录后再试。';
    }
    if (error.status === 403) {
      return describeDeny(error.details);
    }
    if (error.status === 404) {
      return '员工不存在或不属于当前租户（404），保存失败，未写入任何覆盖。';
    }
    if (error.status === 409) {
      return '版本冲突（If-Match 409）：该员工当前覆盖已被他人修改，请核对服务端最新值后再保存。';
    }
    if (error.status === 422) {
      return `覆盖内容未通过校验（422）：${error.message}`;
    }
    if (error.status === 0 || error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT') {
      return `保存失败：${error.message}（${error.code}），未确认是否落库，请刷新后核对。`;
    }
    return `保存失败：${error.message}（${error.code}）`;
  }
  return '保存失败，请稍后重试。';
}

/** 保存冲突判定：409（If-Match 强 ETag 不一致 / 版本冲突）。 */
export function isOverrideConflictError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409;
}

type ReadOverridesFn = (
  employeeId: string,
  options?: { signal?: AbortSignal },
) => Promise<PermissionOverridesSnapshot>;

export interface OverrideReadHandlers {
  readonly onStart?: () => void;
  readonly onSuccess?: (snapshot: PermissionOverridesSnapshot) => void;
  readonly onError?: (text: string) => void;
  readonly onFinish?: () => void;
}

export interface OverrideReadResult {
  readonly stale: boolean;
  readonly ok: boolean;
  readonly snapshot: PermissionOverridesSnapshot | null;
  readonly errorText: string | null;
}

/**
 * 员工覆盖读取器：用请求序号 + AbortController 做「只认最新一次」隔离。
 * 切换员工 / 面板重开 / 保存后重新加载时，旧请求即使晚到也会被丢弃，
 * 不会把上一位员工（或旧版本）的覆盖盖到当前员工上。
 */
export class PermissionOverrideReader {
  private sequence = 0;
  private controller: AbortController | null = null;

  constructor(private readonly read: ReadOverridesFn = readPermissionOverrides) {}

  /** 作废所有在途读取并取消请求（组件卸载 / 员工切换时调用）。 */
  cancel(): void {
    this.sequence += 1;
    this.controller?.abort();
    this.controller = null;
  }

  async load(employeeId: string, handlers: OverrideReadHandlers = {}): Promise<OverrideReadResult> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const token = ++this.sequence;
    handlers.onStart?.();
    try {
      const result = await this.read(employeeId, { signal: controller.signal });
      if (token !== this.sequence || controller.signal.aborted) {
        return { stale: true, ok: false, snapshot: null, errorText: null };
      }
      const snapshot: PermissionOverridesSnapshot = {
        items: result?.items ?? [],
        etag: result?.etag ?? null,
      };
      handlers.onSuccess?.(snapshot);
      return { stale: false, ok: true, snapshot, errorText: null };
    } catch (error) {
      if (token !== this.sequence || controller.signal.aborted) {
        return { stale: true, ok: false, snapshot: null, errorText: null };
      }
      const errorText = describeOverridesReadError(error);
      handlers.onError?.(errorText);
      return { stale: false, ok: false, snapshot: null, errorText };
    } finally {
      if (token === this.sequence) handlers.onFinish?.();
    }
  }
}

export interface SaveOverridesOutcome {
  readonly status: 'ok' | 'conflict' | 'saved-unverified' | 'error';
  readonly etag: string | null;
  readonly reloaded: PermissionOverridesSnapshot | null;
  readonly message: { readonly kind: 'ok' | 'error'; readonly text: string };
}

/**
 * 保存覆盖并按权限读回（#566）：
 * - 有读写权限：PATCH 拿到新 ETag 后再 GET，返回服务端已落库的 items（不信本地拼接）；
 *   PATCH 成功但重读失败 → `saved-unverified`（已写入、清草稿、禁用旧版本，重读有效强版本后才可再保存）；
 * - 只有 update 无 read：PATCH 成功后不发无权 GET，返回 `ok` + 响应新 ETag，明确“已保存但无读取权限”；
 * - 409 冲突：重读服务端最新值并保留冲突提示，etag 取重读结果（没有有效强 ETag 则禁止重试）；
 * - 401/403/404/422/网络：返回明确错误，不假成功。
 */
export async function saveOverridesAndReload(
  employeeId: string,
  overrides: readonly PermissionOverrideEntry[],
  options: { etag?: string | null; signal?: AbortSignal; canRead?: boolean } = {},
): Promise<SaveOverridesOutcome> {
  const canRead = options.canRead ?? true;
  let savedEtag: string | null = null;
  try {
    const saved = await updatePermissionOverrides(employeeId, overrides, {
      dryRun: false,
      etag: normalizeStrongEtag(options.etag) ?? undefined,
      signal: options.signal,
    });
    savedEtag = normalizeStrongEtag(saved?.etag);
  } catch (error) {
    if (isOverrideConflictError(error)) {
      let reloaded: PermissionOverridesSnapshot | null = null;
      let reloadError: string | null = null;
      try {
        reloaded = await readPermissionOverrides(employeeId, { signal: options.signal });
      } catch (readErr) {
        reloadError = describeOverridesReadError(readErr);
      }
      const reloadedEtag = normalizeStrongEtag(reloaded?.etag);
      const base = describeOverrideSaveError(error);
      return {
        status: 'conflict',
        // 重读没拿到有效强 ETag 时清空旧值（null），避免沿用过期/弱版本。
        etag: reloadedEtag,
        reloaded,
        message: {
          kind: 'error',
          text:
            reloaded && reloadedEtag
              ? `${base} 已刷新服务端最新值，请核对后重新保存。`
              : reloaded
                ? `${base} 已刷新最新值但服务端未返回有效强版本 ETag，为防无版本覆盖已禁止重试；请关闭面板重开后再试。`
                : `${base} 刷新最新覆盖失败：${reloadError ?? '请稍后重试'}；请关闭面板重开后再试。`,
        },
      };
    }
    return {
      status: 'error',
      etag: normalizeStrongEtag(options.etag),
      reloaded: null,
      message: { kind: 'error', text: describeOverrideSaveError(error) },
    };
  }

  if (!canRead) {
    // 只有 update 无 read：不发送必然 403 的 GET，不清空/伪造当前覆盖，只确认写入并采用响应新版本。
    return {
      status: 'ok',
      etag: savedEtag,
      reloaded: null,
      message: {
        kind: 'ok',
        text: `已保存 ${overrides.length} 项覆盖并立即生效；当前账号缺少 permission.read，无法读回当前覆盖（不代表没有覆盖）。`,
      },
    };
  }

  // 有读写权限：保存成功后再从服务端读回，服务端才是真源（与基线一致的项会被清掉）。
  try {
    const reloaded = await readPermissionOverrides(employeeId, { signal: options.signal });
    const reloadedEtag = normalizeStrongEtag(reloaded.etag);
    return {
      status: 'ok',
      etag: reloadedEtag ?? savedEtag,
      reloaded,
      message: { kind: 'ok', text: `已保存 ${overrides.length} 项覆盖，立即生效。` },
    };
  } catch (error) {
    return {
      status: 'saved-unverified',
      // 不沿用旧 ETag，也不把写入响应版本当成已核对版本；必须重读拿到有效强版本后才可再保存。
      etag: null,
      reloaded: null,
      message: {
        kind: 'error',
        text: `已保存 ${overrides.length} 项覆盖（写入已成功），但重新读取服务端最新覆盖失败，当前覆盖未能确认：${describeOverridesReadError(error)} 已清除待提交草稿并禁止沿用旧版本；请关闭面板重开后重新读取有效版本再保存。`,
      },
    };
  }
}

export function PermissionOverridePanel({
  employee,
  me,
  positions,
  positionsUnavailable,
  onClose,
}: OverridePanelProps) {
  /** 本次勾选：true=加权 / false=减权；与基线一致的项提交后服务端会自动清掉覆盖行。 */
  const [selection, setSelection] = useState<Map<string, boolean>>(new Map());
  /** 服务端已落库的个人覆盖（打开面板 / 保存成功后从读端点重拉）。 */
  const [applied, setApplied] = useState<readonly PermissionOverrideEntry[]>([]);
  const [overridesLoading, setOverridesLoading] = useState(true);
  const [overridesError, setOverridesError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [lastEtag, setLastEtag] = useState<string | null>(null);
  // 冲突后若未能重新读取到有效版本 ETag，禁止继续提交，避免悄悄变成无版本覆盖。
  const [versionBlocked, setVersionBlocked] = useState(false);
  // PATCH 已成功但重读失败：已写入却未能确认，清草稿/旧版本，重读拿到有效强版本后才可再保存。
  const [savedUnverified, setSavedUnverified] = useState(false);

  const readerRef = useRef<PermissionOverrideReader | null>(null);
  if (readerRef.current === null) {
    readerRef.current = new PermissionOverrideReader();
  }
  const activeRef = useRef(true);
  const currentEmployeeIdRef = useRef(employee.id);
  currentEmployeeIdRef.current = employee.id;

  const callerIsOwner = hasFullScope(me.scope);
  const callerScope = me.scope as ScopeMatrix;
  const canReadPermission = allows(callerScope, 'permission', 'read');
  const canWritePermission = allows(callerScope, 'permission', 'update');
  const readOnly = !canWritePermission;
  // 有读权限者必须先从 GET 取得有效版本 ETag 才能写；只有 update 无 read 的独立写语义不受此限。
  const versionGuardBlocked =
    savedUnverified ||
    versionBlocked ||
    (canReadPermission && (overridesLoading || overridesError !== null || lastEtag === null));

  useEffect(() => {
    activeRef.current = true;
    const reader = readerRef.current!;
    // 切换员工（或面板重开）先清掉上一位员工的状态，再发起只认最新一次的读取。
    setApplied([]);
    setSelection(new Map());
    setMessage(null);
    setLastEtag(null);
    setVersionBlocked(false);
    setSavedUnverified(false);
    setOverridesError(null);
    setBusy(null);
    if (!canReadPermission) {
      // 没有读权限时不能请求 GET 并把 403 当成「暂无覆盖」；明确告知未知状态。
      setOverridesLoading(false);
      setOverridesError('缺少 permission.read，无法读取已配置的个人覆盖（不代表没有覆盖）。');
      return () => {
        activeRef.current = false;
        reader.cancel();
      };
    }
    void reader.load(employee.id, {
      onStart: () => setOverridesLoading(true),
      onSuccess: (snapshot) => {
        setApplied(snapshot.items);
        setLastEtag(normalizeStrongEtag(snapshot.etag));
        setVersionBlocked(false);
        setSavedUnverified(false);
        setOverridesError(null);
      },
      onError: (text) => {
        setApplied([]);
        setOverridesError(text);
      },
      onFinish: () => setOverridesLoading(false),
    });
    return () => {
      activeRef.current = false;
      reader.cancel();
    };
  }, [employee.id, canReadPermission]);
  const isSelf = employee.id === me.employeeId;

  /**
   * 服务端硬约束（permission-overrides.ts）：
   * - `callerEmployeeId === targetId` 一律 403 SELF_ESCALATION_DENIED（含老板改自己）；
   * - 老板是「免配全权」——`computeAuthz` 在 `is_owner` 分支直接返回全量，
   *   不读岗位、不读覆盖，所以给老板写覆盖**保存成功但权限不变**。
   *
   * 口径（2026-12-06 负责人拍板）：老板永远全权、不可改小。
   * 既然改了不生效，就不该给出可点的编辑入口——否则就是「预览通过、保存成功、实际无效」的假功能。
   */
  const blockedSelf = isSelf;
  const blockedOwner = employee.isOwner;
  const blocked = blockedSelf || blockedOwner;

  /** 岗位基线：员工各岗位模板的并集（只读对照用）。 */
  const baseline = useMemo(() => {
    const set = new Set<string>();
    if (positions === null) return set;
    for (const binding of employee.companies) {
      const position = positions.find((p) => p.id === binding.positionId);
      if (!position) continue;
      for (const entry of position.actions) {
        for (const action of entry.actions) set.add(entryKey(entry.domain, action));
      }
    }
    return set;
  }, [positions, employee]);

  const selectable = useMemo(() => {
    const set = new Set<string>();
    for (const entry of me.scope) {
      for (const action of entry.actions) set.add(entryKey(entry.domain, action));
    }
    return set;
  }, [me.scope]);

  function toggle(domain: string, action: string, granted: boolean): void {
    if (readOnly || versionBlocked || blocked || busy !== null) return;
    if (!selectable.has(entryKey(domain, action)) && !callerIsOwner) return;
    setSelection((prev) => {
      const next = new Map(prev);
      const key = entryKey(domain, action);
      if (next.get(key) === granted) {
        next.delete(key);
      } else {
        next.set(key, granted);
      }
      return next;
    });
  }

  const payload: PermissionOverrideEntry[] = [...selection.entries()].map(([key, granted]) => {
    const [domain, action] = key.split('.');
    return { domain: domain!, action: action!, granted };
  });

  function isActiveTarget(targetId: string): boolean {
    return activeRef.current && currentEmployeeIdRef.current === targetId;
  }

  async function submit(dryRun: boolean): Promise<void> {
    if (payload.length === 0) return;
    if (readOnly) {
      setMessage({ kind: 'error', text: '缺少 permission.update，不能提交个人权限覆盖。' });
      return;
    }
    if (versionBlocked) {
      setMessage({
        kind: 'error',
        text: '版本冲突后尚未重新读取到最新版本，已禁止无版本提交；请关闭面板重开后再试。',
      });
      return;
    }
    if (savedUnverified) {
      setMessage({
        kind: 'error',
        text: '上次保存已写入但未能确认最新版本，已清除旧草稿并禁止沿用旧版本；请关闭面板重开后重新读取有效版本再保存。',
      });
      return;
    }
    if (canReadPermission && (overridesLoading || overridesError !== null || lastEtag === null)) {
      setMessage({
        kind: 'error',
        text: overridesLoading
          ? '当前覆盖仍在读取中，尚未取得版本 ETag，不能无版本提交，请等待读取完成。'
          : overridesError !== null
            ? '当前覆盖读取失败，未取得版本 ETag，不能无版本提交；请关闭面板重开后重试。'
            : '服务端未返回有效版本 ETag，不能无版本提交；请关闭面板重开后重试。',
      });
      return;
    }
    const targetId = employee.id;
    const submitted = payload;
    setBusy(dryRun ? 'preview' : 'save');
    setMessage(null);
    try {
      if (dryRun) {
        // 预览不会抛错：服务端把越权 / 版本冲突收进 200 的 valid:false + errors，
        // 必须自己看 valid，否则会把"被拒绝"显示成"预览通过"。
        const result = await updatePermissionOverrides(targetId, submitted, {
          dryRun: true,
          etag: lastEtag ?? undefined,
        });
        if (!isActiveTarget(targetId)) return;
        setMessage(describeDryRunResult(result));
        return;
      }

      const outcome = await saveOverridesAndReload(targetId, submitted, {
        etag: lastEtag,
        canRead: canReadPermission,
      });
      if (!isActiveTarget(targetId)) return;

      if (outcome.status === 'ok' || outcome.status === 'conflict' || outcome.status === 'saved-unverified') {
        // 保存/冲突/已写入未确认后作废旧的在途初始读取，防止它晚到覆盖当前状态。
        readerRef.current?.cancel();
        setOverridesLoading(false);
      }
      if (outcome.status === 'ok') {
        if (outcome.reloaded) {
          setApplied(outcome.reloaded.items);
          setOverridesError(null);
        }
        // 无读权限的仅写用户：outcome.reloaded 为 null，保留“无法读取”提示且不清空为“暂无覆盖”。
        setLastEtag(normalizeStrongEtag(outcome.etag));
        setVersionBlocked(false);
        setSavedUnverified(false);
        setSelection(new Map());
        setMessage(outcome.message);
      } else if (outcome.status === 'conflict') {
        const freshEtag = normalizeStrongEtag(outcome.etag);
        const hasFreshVersion = freshEtag !== null;
        if (outcome.reloaded) {
          setApplied(outcome.reloaded.items);
          setOverridesError(null);
        } else {
          setOverridesError('版本冲突后重新读取服务端最新覆盖失败，请关闭面板重开后再试。');
        }
        // 冲突保留待核对草稿：只有重读拿到新 ETag 才允许继续保存；失败则禁止无版本覆盖。
        setLastEtag(freshEtag);
        setVersionBlocked(!hasFreshVersion);
        setSavedUnverified(false);
        setMessage(outcome.message);
      } else if (outcome.status === 'saved-unverified') {
        // PATCH 已成功但重读失败：清已提交草稿、清过期覆盖展示、禁用旧版本；重开面板重新读取后才可再保存。
        setApplied([]);
        setOverridesError(
          '已写入但未能确认：保存已成功，但重新读取服务端最新覆盖失败，当前覆盖无法确认；已清除待提交草稿并禁止沿用旧版本，请关闭面板重开后重新读取有效版本。',
        );
        setLastEtag(null);
        setVersionBlocked(false);
        setSavedUnverified(true);
        setSelection(new Map());
        setMessage(outcome.message);
      } else {
        // 真正 PATCH 失败（非 409/重读失败）：保留待核对草稿与旧版本，用户可修正后重试。
        setMessage(outcome.message);
      }
    } catch (error) {
      if (!isActiveTarget(targetId)) return;
      if (isRequestOriginRejection(error)) {
        setMessage({ kind: 'error', text: `提交失败：${REQUEST_ORIGIN_REJECTION_MESSAGE}` });
      } else if (error instanceof ApiError && error.status === 403) {
        setMessage({ kind: 'error', text: describeDeny(error.details) });
      } else if (error instanceof ApiError) {
        setMessage({ kind: 'error', text: `${error.message}（${error.code}）` });
      } else {
        setMessage({ kind: 'error', text: '提交失败，请稍后重试。' });
      }
    } finally {
      if (isActiveTarget(targetId)) setBusy(null);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="关闭面板"
        onClick={onClose}
        className="absolute inset-0 bg-slate-900/30"
      />
      <aside className="relative z-10 flex h-full w-full max-w-2xl flex-col overflow-hidden bg-white shadow-xl">
        <header className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">
              权限覆盖 · {employee.name}
              <span className="ml-2 font-mono text-xs text-slate-400">{employee.employeeNo}</span>
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              岗位：{employee.companies.map((c) => `${c.companyName}·${c.positionName}`).join('、') || '未绑定'}
              {employee.isOwner ? ' · 老板' : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-500 hover:bg-slate-50"
          >
            关闭
          </button>
        </header>

        {readOnly && (
          <div className="alert alert-info">
            只读：缺少 permission.update，仅可查看个人权限覆盖，不能修改或保存。
          </div>
        )}
        {versionBlocked && (
          <div className="alert alert-bad">
            版本未确认：冲突后未能重新读取到最新版本 ETag，已禁止提交；请关闭面板重开后再试。
          </div>
        )}
        {canReadPermission &&
          !versionBlocked &&
          (overridesLoading || overridesError !== null || lastEtag === null) && (
            <div className={savedUnverified ? 'alert alert-bad' : 'alert alert-info'}>
              {savedUnverified
                ? '已写入但未能确认：保存已成功，但重新读取服务端最新覆盖失败，当前覆盖不可确认；已清待提交草稿并禁用旧版本，请关闭面板重开后重新读取有效版本再保存。'
                : overridesLoading
                  ? '版本读取中：首次读取完成前不能保存（防止无版本写入）。'
                  : overridesError !== null
                    ? '版本未读取：当前覆盖读取失败，无法确认版本，不能保存；请关闭面板重开后重试。'
                    : '版本未返回：服务端未返回有效 ETag，不能无版本保存；请关闭面板重开后重试。'}
            </div>
          )}
        {blocked && (
          <div className="border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-800">
            {blockedSelf
              ? '不能修改自己的权限（服务端一律拒绝自我提权）；如需调整请联系老板或另一位有权限的同事。'
              : '老板默认全部权限（免配全权），这里的覆盖对老板不生效，因此不提供编辑入口。'}
          </div>
        )}
        {positionsUnavailable && (
          <div className="border-b border-slate-200 bg-slate-50 px-5 py-2 text-xs text-slate-500">
            岗位模板读取失败，基线列暂不可对照；覆盖提交不受影响。
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-400">
                  <th className="py-2 pr-3 font-medium">功能域</th>
                  {ACTION_WORDS.map((a) => (
                    <th key={a.key} className="py-2 px-1.5 text-center font-medium" title={a.key}>
                      {a.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {DOMAIN_WORDS.map((d) => (
                  <tr key={d.key} className="border-b border-slate-100">
                    <td className="py-1.5 pr-3 text-slate-700">{d.label}</td>
                    {ACTION_WORDS.map((a) => {
                      const key = entryKey(d.key, a.key);
                      const inBaseline = baseline.has(key);
                      const selected = selection.get(key);
                      const disabled = readOnly || versionBlocked || blocked || (!callerIsOwner && !selectable.has(key));
                      return (
                        <td key={a.key} className="px-1.5 py-1.5 text-center">
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => toggle(d.key, a.key, !inBaseline)}
                            title={
                              versionBlocked
                                ? '版本未确认，请关闭面板重开后再试'
                                : readOnly
                                  ? '缺少 permission.update，只读查看'
                                  : disabled
                                    ? '超出你自己的权限，不可选择'
                                    : inBaseline
                                  ? '岗位已有（点击=减权）'
                                  : '岗位没有（点击=加权）'
                            }
                            className={[
                              'h-6 w-6 rounded border text-xs leading-none',
                              selected === true
                                ? 'border-emerald-500 bg-emerald-500 text-white'
                                : selected === false
                                  ? 'border-rose-500 bg-rose-500 text-white'
                                  : inBaseline
                                    ? 'border-slate-300 bg-slate-100 text-slate-500'
                                    : 'border-slate-200 bg-white text-slate-300',
                              disabled ? 'cursor-not-allowed opacity-40' : 'hover:border-slate-400',
                            ].join(' ')}
                          >
                            {inBaseline && selected === undefined ? '✓' : selected === false ? '−' : ''}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="mt-3 text-xs text-slate-400">
            深底「✓」= 岗位基线已有；绿 = 本次加权、红 = 本次减权（仅减权不受「不能超出自己权限」限制）。
            「看价」是数据可见性开关，不进岗位模板（D4）。
          </p>

          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
            <div className="font-medium">
              当前个人覆盖（{overridesError ? '—' : applied.length} 项 · 来源：服务端）
            </div>
            <div className="mt-1 leading-5">
              {overridesLoading
                ? '加载中…'
                : overridesError
                  ? overridesError
                  : formatOverrideEntries(applied)}
            </div>
            <div className="mt-1 text-slate-400">
              来源：服务端 GET /employees/{employee.id}/permissions（仅已落库的加/减覆盖；无覆盖表示岗位基线生效）
            </div>
          </div>
        </div>

        <footer className="border-t border-slate-200 px-5 py-3">
          {message && (
            <div
              className={[
                'mb-2 rounded px-3 py-2 text-xs',
                message.kind === 'ok'
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-rose-50 text-rose-700',
              ].join(' ')}
              role="status"
            >
              {message.text}
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-slate-400">
              {payload.length > 0 ? `已勾选 ${payload.length} 项` : '点击表格勾选加减项'}
              {lastEtag ? ` · ETag ${lastEtag}` : ''}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={readOnly || versionGuardBlocked || blocked || payload.length === 0 || busy !== null}
                title={
                  versionBlocked
                    ? '版本未确认，请关闭面板重开后再试'
                    : savedUnverified
                      ? '已写入但未能确认最新版本，请关闭面板重开后重新读取'
                      : versionGuardBlocked
                        ? overridesLoading
                          ? '版本读取中，读取完成前不能提交'
                          : '无法确认版本，不能无版本提交'
                        : readOnly
                          ? '缺少 permission.update，只读查看'
                          : undefined
                }
                onClick={() => submit(true)}
                className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'preview' ? '预览中…' : '预览（不落库）'}
              </button>
              <button
                type="button"
                disabled={readOnly || versionGuardBlocked || blocked || payload.length === 0 || busy !== null}
                title={
                  versionBlocked
                    ? '版本未确认，请关闭面板重开后再试'
                    : savedUnverified
                      ? '已写入但未能确认最新版本，请关闭面板重开后重新读取'
                      : versionGuardBlocked
                        ? overridesLoading
                          ? '版本读取中，读取完成前不能提交'
                          : '无法确认版本，不能无版本提交'
                        : readOnly
                          ? '缺少 permission.update，只读查看'
                          : undefined
                }
                onClick={() => submit(false)}
                className="rounded bg-slate-900 px-3 py-1.5 text-sm text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'save' ? '保存中…' : '保存覆盖'}
              </button>
            </div>
          </div>
        </footer>
      </aside>
    </div>
  );
}
