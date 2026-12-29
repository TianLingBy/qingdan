// #659 第四阶段：部署维护的只读脱敏摘要读取（固定路径 + 严格 schema + 状态机）。
//
// 边界：
// - 只读取固定路径 /run/qingdan-ops/summary.json 或隔离测试注入的读取器；
// - 不接受 HTTP/请求路径、环境变量或任意文件读取，不调用 shell、不读备份内容；
// - 严格 schema：采集时间、有限条数版本/短 SHA/备份结果/有限枚举告警，无任意消息/路径/URL/日志/个人数据；
// - 缺失/错误/超限/过时/未来均显式状态与 notice，不冒充当前健康状态；失败不影响工作台统计。
import { readFile, stat } from 'node:fs/promises';
import {
  OpsSummaryFileSchema,
  type DeveloperOverviewDeployment,
} from '@qingdan/contracts';

export const OPS_SUMMARY_PATH = '/run/qingdan-ops/summary.json';
export const OPS_SUMMARY_MAX_BYTES = 16 * 1024;
export const OPS_SUMMARY_MAX_AGE_MS = 15 * 60 * 1000;
export const OPS_SUMMARY_FUTURE_SKEW_MS = 5 * 60 * 1000;

export type OpsSummaryReadResult =
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: 'missing' }
  | { readonly status: 'oversized' }
  | { readonly status: 'unreadable' };

export type OpsSummaryReader = () => Promise<OpsSummaryReadResult>;

const defaultSummaryReader: OpsSummaryReader = async () => {
  try {
    const info = await stat(OPS_SUMMARY_PATH);
    if (!info.isFile()) return { status: 'unreadable' };
    if (info.size > OPS_SUMMARY_MAX_BYTES) return { status: 'oversized' };
    const text = await readFile(OPS_SUMMARY_PATH, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > OPS_SUMMARY_MAX_BYTES) {
      return { status: 'oversized' };
    }
    return { status: 'ok', text };
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable' };
  }
};

let readerOverride: OpsSummaryReader | null = null;

/** 隔离测试专用读取器注入；生产始终使用固定路径 defaultSummaryReader。 */
export function setOpsSummaryReaderForTests(reader: OpsSummaryReader | null): void {
  readerOverride = reader;
}

export function currentOpsSummaryReader(): OpsSummaryReader {
  return readerOverride ?? defaultSummaryReader;
}

function emptyDeployment(
  status: 'missing' | 'invalid' | 'oversized' | 'unreadable',
  notice: DeveloperOverviewDeployment['notices'][number],
): DeveloperOverviewDeployment {
  return {
    status,
    capturedAt: null,
    releases: null,
    backups: null,
    alerts: null,
    notices: [notice],
  };
}

/**
 * 读取并判定部署摘要状态：只在有效且新鲜时返回 ok；过时数据显式 stale（仍带旧采集时间），
 * 缺失/非法/超限/不可读/未来时间均显式未知，不以旧快照冒充当前状态。
 */
export async function readDeploymentSummary(
  sampledAt: Date,
  reader: OpsSummaryReader = currentOpsSummaryReader(),
): Promise<DeveloperOverviewDeployment> {
  try {
    let read: OpsSummaryReadResult;
    try {
      read = await reader();
    } catch {
      return emptyDeployment('unreadable', 'DEPLOYMENT_SUMMARY_UNREADABLE');
    }
    if (read.status === 'missing') {
      return emptyDeployment('missing', 'DEPLOYMENT_SUMMARY_MISSING');
    }
    if (read.status === 'oversized') {
      return emptyDeployment('oversized', 'DEPLOYMENT_SUMMARY_OVERSIZED');
    }
    if (read.status === 'unreadable') {
      return emptyDeployment('unreadable', 'DEPLOYMENT_SUMMARY_UNREADABLE');
    }
    if (Buffer.byteLength(read.text, 'utf8') > OPS_SUMMARY_MAX_BYTES) {
      return emptyDeployment('oversized', 'DEPLOYMENT_SUMMARY_OVERSIZED');
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(read.text);
    } catch {
      return emptyDeployment('invalid', 'DEPLOYMENT_SUMMARY_INVALID');
    }
    const parsed = OpsSummaryFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return emptyDeployment('invalid', 'DEPLOYMENT_SUMMARY_INVALID');
    }
    const capturedMs = Date.parse(parsed.data.capturedAt);
    if (!Number.isFinite(capturedMs)) {
      return emptyDeployment('invalid', 'DEPLOYMENT_SUMMARY_INVALID');
    }
    const sampledMs = sampledAt.getTime();
    if (capturedMs > sampledMs + OPS_SUMMARY_FUTURE_SKEW_MS) {
      return emptyDeployment('invalid', 'DEPLOYMENT_SUMMARY_FUTURE');
    }
    if (sampledMs - capturedMs > OPS_SUMMARY_MAX_AGE_MS) {
      return {
        status: 'stale',
        capturedAt: new Date(capturedMs).toISOString(),
        releases: parsed.data.releases,
        backups: parsed.data.backups,
        alerts: parsed.data.alerts,
        notices: ['DEPLOYMENT_SUMMARY_STALE'],
      };
    }
    return {
      status: 'ok',
      capturedAt: new Date(capturedMs).toISOString(),
      releases: parsed.data.releases,
      backups: parsed.data.backups,
      alerts: parsed.data.alerts,
      notices: [],
    };
  } catch {
    return emptyDeployment('unreadable', 'DEPLOYMENT_SUMMARY_UNREADABLE');
  }
}
