import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDatabase, type TestDatabase } from '../../testing/pglite.js';
import { testConfig } from '../config.js';
import { assertSchemaReady, REQUIRED_MIGRATIONS, SchemaOutOfDateError } from './schema-guard.js';

/**
 * 启动期结构守卫：代码依赖新列时，库落后必须**启动失败**，
 * 而不是让用户在业务路径上撞 500。
 */

describe('schema-guard 启动期结构检查', () => {
  const opened: TestDatabase[] = [];

  async function open(options?: { migrate?: boolean }): Promise<TestDatabase> {
    const test = await createTestDatabase(options);
    opened.push(test);
    return test;
  }

  afterAll(async () => {
    for (const test of opened) await test.database.close();
  });

  it('迁移齐全时通过', async () => {
    const test = await open();
    await expect(assertSchemaReady(test.database)).resolves.toBeUndefined();
  });

  it('缺 0026 时拒绝，并把缺失的迁移名写进提示', async () => {
    const test = await open();
    await test.database.query(`DELETE FROM schema_migrations WHERE id = $1`, [
      '0026_settlement_orders_settled_at.sql',
    ]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 0026_settlement_orders_settled_at\.sql/,
    );
    expect(REQUIRED_MIGRATIONS).toContain('0026_settlement_orders_settled_at.sql');
  });

  it('库完全没跑过迁移时给出可执行的提示', async () => {
    const test = await open({ migrate: false });
    await expect(assertSchemaReady(test.database)).rejects.toThrow(/数据库还没有跑过迁移/);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(/pnpm -C apps\/api migrate/);
  });

  it('buildApp 在有库时把结构落后变成启动失败（onReady）', async () => {
    const test = await open();
    await test.database.query(`DELETE FROM schema_migrations WHERE id = $1`, [
      '0026_settlement_orders_settled_at.sql',
    ]);
    const app = buildApp({ config: testConfig(), database: test.database });
    await expect(app.ready()).rejects.toThrow(SchemaOutOfDateError);
  });

  it('只缺 011 也必须拒绝并指名 011；补回后才允许启动', async () => {
    // #600 B2：011 决定整户停用只清登录码、不误清换号码。
    // 其余 REQUIRED 全部在册、只少这一条时，仍必须启动失败，不能静默跑 00900 旧语义。
    const test = await open();
    await test.database.query(`DELETE FROM schema_migrations WHERE id = $1`, [
      '20261208001100_tenant_status_login_scope.sql',
    ]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261208001100_tenant_status_login_scope\.sql/,
    );
    expect(REQUIRED_MIGRATIONS).toContain('20261208001100_tenant_status_login_scope.sql');

    // 补回后（guard 只读 id）应能启动。
    await test.database.query(`INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)`, [
      '20261208001100_tenant_status_login_scope.sql',
      'guard-test',
    ]);
    await expect(assertSchemaReady(test.database)).resolves.toBeUndefined();
  });

  it('012/013（首位归属与改名）也必须登记并在各自缺失时拒绝', async () => {
    const ids = ['20261208001200_primary_owner_binding.sql', '20261208001300_rename_names.sql'];
    for (const id of ids) {
      expect(REQUIRED_MIGRATIONS).toContain(id);
      const test = await open();
      await test.database.query(`DELETE FROM schema_migrations WHERE id = $1`, [id]);
      await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
      await expect(assertSchemaReady(test.database)).rejects.toThrow(
        new RegExp(`缺少迁移 ${id.replace(/\./g, '\\.')}`),
      );
    }
  });

  it('20261230000100（员工登录状态读取）也必须登记并在缺失时拒绝', async () => {
    const id = '20261230000100_developer_employee_login.sql';
    expect(REQUIRED_MIGRATIONS).toContain(id);
    const test = await open();
    await test.database.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261230000100_developer_employee_login\.sql/,
    );
  });

  it('20261230000200（员工临时密码签发）也必须登记并在缺失时拒绝', async () => {
    const id = '20261230000200_developer_employee_password.sql';
    expect(REQUIRED_MIGRATIONS).toContain(id);
    const test = await open();
    await test.database.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261230000200_developer_employee_password\.sql/,
    );
  });

  it('20261230000300（工作台与审计投影）也必须登记并在缺失时拒绝', async () => {
    const id = '20261230000300_developer_ops_workbench.sql';
    expect(REQUIRED_MIGRATIONS).toContain(id);
    const test = await open();
    await test.database.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261230000300_developer_ops_workbench\.sql/,
    );
  });

  it('20261230000400（D111 业务只读身份投影）也必须登记并在缺失时拒绝', async () => {
    const id = '20261230000400_developer_business_identity.sql';
    expect(REQUIRED_MIGRATIONS).toContain(id);
    const test = await open();
    await test.database.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261230000400_developer_business_identity\.sql/,
    );
  });

  it('20261230000500（公网运维双重验证状态）也必须登记并在缺失时拒绝', async () => {
    const id = '20261230000500_developer_mfa.sql';
    expect(REQUIRED_MIGRATIONS).toContain(id);
    const test = await open();
    await test.database.query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(SchemaOutOfDateError);
    await expect(assertSchemaReady(test.database)).rejects.toThrow(
      /缺少迁移 20261230000500_developer_mfa\.sql/,
    );
  });
});
