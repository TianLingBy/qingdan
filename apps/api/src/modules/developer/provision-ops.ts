// #659 第一阶段受控运维 CLI（本地候选、未注册 HTTP、不读取运行时 DATABASE_URL）：
//   - 只通过专用 ADMIN_OPS_DATABASE_URL 执行；凭据只从标准输入固定 JSON 传入，不接受命令行参数；
//   - 单次原子预置固定 1+7：独立运维主账号（启用并显式授予全部运维权限）+ 7 个从 INSERT 起即停用的子账号；
//   - 输入必须逐项显式给出 tenantId、companyId、唯一 owner 的 employeeId+phone、七个 employeeId+phone；
//     拒绝自动发现/自动提升，不接受任何权限/状态/密码字段，姓名与身份只用已核对员工数据；
//   - 复用现有受控实现：正常运维锁、固定顺序行锁、双身份绑定、首个 bootstrap、唯一主账号与单一公司只读授权；
//   - 整个流程单事务、逐项平台审计，任一失败完全回滚；只回显汇总计数与固定错误码，不打印敏感字段或原始错误；
//   - 不签发密码、不生成会话、不修改任何员工数据。
// 运行：node apps/api/dist/modules/developer/provision-ops.js
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import { AppError } from '@qingdan/contracts';
import { createPgDatabase, type Database } from '../../platform/db/client.js';
import { lockAdminMaintenance } from './accounts.js';
import {
  bootstrapAdminInTx,
  changeBusinessCompanyGrantInTx,
  changeScopeGrantInTx,
  designateReadPrimaryInTx,
  OPERATOR_SCOPE_COLUMNS,
  operatorAudit,
} from './accounts-ops.js';
import { grantDualIdentityInTx } from './dual-identity-ops.js';

export const PROVISION_COMMAND_MAX_BYTES = 4096;

const PhoneSchema = z.string().regex(/^1[0-9]{10}$/);
const TargetRefSchema = z
  .object({
    employeeId: z.string().uuid(),
    phone: PhoneSchema,
  })
  .strict();

const ProvisionCommandSchema = z
  .object({
    op: z.literal('provision-ops'),
    tenantId: z.string().uuid(),
    companyId: z.string().uuid(),
    owner: TargetRefSchema,
    subAccounts: z.array(TargetRefSchema).length(7),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = [value.owner.employeeId, ...value.subAccounts.map((item) => item.employeeId)];
    const phones = [value.owner.phone, ...value.subAccounts.map((item) => item.phone)];
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', message: '不允许重复员工' });
    }
    if (new Set(phones).size !== phones.length) {
      ctx.addIssue({ code: 'custom', message: '不允许重复手机号' });
    }
  });

export type ProvisionCommand = z.infer<typeof ProvisionCommandSchema>;

export interface ProvisionSummary {
  readonly mainAccounts: number;
  readonly disabledAccounts: number;
}

/**
 * 解析单条预置命令。输入只可能是 JSON；失败信息不回显原手机号、姓名或原文。
 * 不接受权限、状态、密码、会话等任何调用方自行指定字段。
 */
export function parseProvisionCommand(raw: string): ProvisionCommand {
  if (Buffer.byteLength(raw, 'utf8') > PROVISION_COMMAND_MAX_BYTES) {
    throw new AppError('VALIDATION_FAILED', '运维命令超长');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('VALIDATION_FAILED', '运维命令必须是合法 JSON');
  }
  const result = ProvisionCommandSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  }
  return result.data;
}

interface TenantRow {
  id: string;
  status: string;
  primary_owner_employee_id: string | null;
}

interface CompanyRow {
  id: string;
  tenant_id: string;
  status: string;
}

interface LockedEmployeeRow {
  id: string;
  tenant_id: string;
  name: string;
  phone: string;
  status: string;
  is_owner: boolean;
}

function adminNameOf(row: LockedEmployeeRow): string {
  const name = row.name.trim();
  if (name.length < 1 || name.length > 20) {
    throw new AppError('VALIDATION_FAILED', '员工姓名不符合运维名册要求');
  }
  return name;
}

/**
 * 单事务原子预置：只处理空运维名册 / 未指定主账号 / 无冲突的首次显式预置。
 *
 * 锁顺序固定：运维锁 -> 租户咨询锁 -> 目标手机号咨询锁（按号码排序）-> 租户行 ->
 * 公司行 -> 同户所有者行 -> 目标员工行（按 id 排序）。全部核对与写入在同一事务内完成。
 */
export async function provisionOps(db: Database, input: ProvisionCommand): Promise<ProvisionSummary> {
  const parsed = ProvisionCommandSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', '运维命令不合法');
  }
  const command = parsed.data;
  const { tenantId, companyId, owner, subAccounts } = command;
  const allPhones = [owner.phone, ...subAccounts.map((item) => item.phone)];
  const allEmployeeIds = [owner.employeeId, ...subAccounts.map((item) => item.employeeId)];
  const sortedEmployeeIds = [...allEmployeeIds].sort();

  try {
    return await db.transaction(async (tx) => {
      // RLS：本事务局部租户上下文，不改 DB 角色。
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

      // 正常运维锁：与既有 bootstrap / 授权 / 主账号指定共用同一把锁。
      await lockAdminMaintenance(tx);
      // 与整户状态、员工状态、改名共用同一把户级咨询锁。
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('developer.customer:' || $1, 0))`,
        [tenantId],
      );
      // 目标手机号按固定顺序加锁，避免与双身份授权/换号流程乱序。
      for (const phone of [...allPhones].sort()) {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtextextended('developer.dual_identity:' || $1, 0))`,
          [phone],
        );
      }

      // 固定顺序行锁：租户 -> 公司 -> 同户所有者 -> 目标员工（按 id）。
      const tenant = await tx.query<TenantRow>(
        'SELECT id, status, primary_owner_employee_id FROM tenant WHERE id = $1 FOR UPDATE',
        [tenantId],
      );
      const tenantRow = tenant.rows[0];
      if (!tenantRow) throw new AppError('NOT_FOUND', '租户不存在');
      if (tenantRow.status !== '启用') throw new AppError('STATE_CONFLICT', '租户不是启用状态');

      const company = await tx.query<CompanyRow>(
        'SELECT id, tenant_id, status FROM company WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
        [companyId, tenantId],
      );
      const companyRow = company.rows[0];
      if (!companyRow) throw new AppError('NOT_FOUND', '同户公司不存在');
      if (companyRow.status !== '启用') throw new AppError('STATE_CONFLICT', '公司不是启用状态');

      // 仅允许空运维名册 / 未指定主账号。
      if ((await tx.query('SELECT id FROM admin_account LIMIT 1')).rows.length) {
        throw new AppError('STATE_CONFLICT', '运维名册非空，仅允许首次预置');
      }
      if ((await tx.query('SELECT account_id FROM developer_read_primary FOR UPDATE')).rows.length) {
        throw new AppError('STATE_CONFLICT', '已指定开发者主账号');
      }
      if (
        (
          await tx.query(
            `SELECT 1 FROM developer_dual_identity_grant
              WHERE phone = ANY($1::text[]) OR employee_id = ANY($2::uuid[])
              LIMIT 1`,
            [allPhones, allEmployeeIds],
          )
        ).rows.length
      ) {
        throw new AppError('STATE_CONFLICT', '目标已存在双身份授权');
      }

      const owners = await tx.query<{ id: string }>(
        'SELECT id FROM employee WHERE tenant_id = $1 AND is_owner = true ORDER BY id FOR UPDATE',
        [tenantId],
      );
      const locked = await tx.query<LockedEmployeeRow>(
        `SELECT id, tenant_id, name, phone, status, is_owner
           FROM employee
          WHERE tenant_id = $1 AND id = ANY($2::uuid[])
          ORDER BY id
          FOR UPDATE`,
        [tenantId, sortedEmployeeIds],
      );
      if (locked.rows.length !== 8) {
        throw new AppError('NOT_FOUND', '目标员工不存在或不属于该租户');
      }
      const byId = new Map(locked.rows.map((row) => [row.id, row]));
      const ownerRow = byId.get(owner.employeeId);
      if (!ownerRow) throw new AppError('NOT_FOUND', '所有者员工不存在或不属于该租户');
      if (owners.rows.length !== 1 || owners.rows[0]!.id !== owner.employeeId) {
        throw new AppError('STATE_CONFLICT', '所有者不唯一或与指定员工不一致');
      }
      if (
        tenantRow.primary_owner_employee_id !== null &&
        tenantRow.primary_owner_employee_id !== owner.employeeId
      ) {
        throw new AppError('STATE_CONFLICT', '租户所有者归属与指定员工不一致');
      }
      if (
        ownerRow.tenant_id !== tenantId ||
        ownerRow.status !== '在职' ||
        ownerRow.phone !== owner.phone ||
        !ownerRow.is_owner
      ) {
        throw new AppError('STATE_CONFLICT', '指定所有者校验失败');
      }
      const ownerName = adminNameOf(ownerRow);

      const subNames = new Map<string, string>();
      for (const sub of subAccounts) {
        const row = byId.get(sub.employeeId);
        if (!row) throw new AppError('NOT_FOUND', '子账号员工不存在或不属于该租户');
        if (
          row.tenant_id !== tenantId ||
          row.status !== '在职' ||
          row.phone !== sub.phone ||
          row.is_owner
        ) {
          throw new AppError('STATE_CONFLICT', '指定子账号校验失败');
        }
        subNames.set(sub.employeeId, adminNameOf(row));
      }

      // 主账号：先显式双身份授权（绑定该员工），再走受控首个 bootstrap（启用），并逐项显式授予全部权限。
      await grantDualIdentityInTx(tx, { phone: owner.phone, employeeId: owner.employeeId });
      const mainId = await bootstrapAdminInTx(tx, ownerName, owner.phone, {
        provisionedKind: 'main',
      });
      for (const scope of Object.keys(OPERATOR_SCOPE_COLUMNS)) {
        await changeScopeGrantInTx(tx, mainId, scope, true);
      }
      await designateReadPrimaryInTx(tx, mainId);
      await changeBusinessCompanyGrantInTx(tx, mainId, tenantId, companyId, true);

      // 7 个停用子账号：先显式双身份授权，INSERT 时即 status='disabled'、全部授权列为 false。
      for (const sub of subAccounts) {
        await grantDualIdentityInTx(tx, { phone: sub.phone, employeeId: sub.employeeId });
        const subId = uuidv7();
        await tx.query(
          `INSERT INTO admin_account
             (id, name, phone, status, can_create, can_update, can_read_customer_accounts,
              can_create_customer_accounts, can_update_customer_accounts,
              can_create_tenants, can_update_tenants, provisioned_kind)
           VALUES ($1, $2, $3, 'disabled', false, false, false, false, false, false, false, 'sub')`,
          [subId, subNames.get(sub.employeeId)!, sub.phone],
        );
        await operatorAudit(tx, 'provision_disabled', subId, {
          tenantId,
          companyId,
          employeeId: sub.employeeId,
          status: 'disabled',
          disabledAtInsert: true,
        });
      }

      await operatorAudit(tx, 'provision_ops', mainId, {
        tenantId,
        companyId,
        ownerEmployeeId: owner.employeeId,
        mainAccountId: mainId,
        mainAccounts: 1,
        disabledAccounts: 7,
      });

      return { mainAccounts: 1, disabledAccounts: 7 };
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as { code?: string }).code;
    if (code === '23505') throw new AppError('STATE_CONFLICT', '唯一约束冲突');
    if (code === '23514' || code === '22P02' || code === '22023') {
      throw new AppError('VALIDATION_FAILED', '目标数据不合法');
    }
    if (code === '42501') throw new AppError('FORBIDDEN', '当前数据库身份无权执行受控预置');
    // 原始错误可能含连接串、手机号或实现细节：不保留也不回显。
    throw new AppError('INTERNAL_ERROR', '受控预置失败');
  }
}

async function readStdinCapped(): Promise<string> {
  let input = '';
  for await (const chunk of process.stdin) {
    input += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    if (Buffer.byteLength(input, 'utf8') > PROVISION_COMMAND_MAX_BYTES) {
      throw new AppError('VALIDATION_FAILED', '运维命令超长');
    }
  }
  return input;
}

export interface ProvisionCliDeps {
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly readStdin?: () => Promise<string>;
  readonly openDatabase?: (url: string) => {
    readonly database: Database;
    readonly close: () => Promise<void>;
  };
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

/** CLI 入口（可注入依赖以便测试）：成功只输出汇总计数 JSON，失败只输出固定错误码。 */
export async function runProvisionCli(deps: ProvisionCliDeps = {}): Promise<number> {
  const argv = deps.argv ?? process.argv;
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  try {
    // 禁止命令行凭据/参数：只允许 node 脚本本身两个 argv。
    if (argv.length > 2) {
      throw new AppError('VALIDATION_FAILED', '不接受命令行参数，命令仅从标准输入传入');
    }
    const url = env.ADMIN_OPS_DATABASE_URL;
    if (!url) throw new AppError('VALIDATION_FAILED', '缺少专用运维连接');
    const raw = await (deps.readStdin ?? readStdinCapped)();
    const command = parseProvisionCommand(raw);
    const openDatabase =
      deps.openDatabase ??
      ((connectionString: string) => {
        const { database } = createPgDatabase(connectionString);
        return { database, close: () => database.close() };
      });
    const connection = openDatabase(url);
    try {
      const summary = await provisionOps(connection.database, command);
      stdout(
        JSON.stringify({
          mainAccounts: summary.mainAccounts,
          disabledAccounts: summary.disabledAccounts,
        }),
      );
      return 0;
    } finally {
      try {
        await connection.close();
      } catch {
        // 关闭连接失败不影响已提交结果，也不输出连接信息或原始错误。
      }
    }
  } catch (error) {
    stderr(error instanceof AppError ? error.code : 'INTERNAL_ERROR');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runProvisionCli()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch(() => {
      console.error('INTERNAL_ERROR');
      process.exitCode = 1;
    });
}
