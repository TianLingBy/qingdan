import { expect, it } from 'vitest';
import { createTestDatabase } from '../../testing/pglite.js';

it('专用角色只能执行带审计的入口，两个角色都不能直接指定主账号或授予公司', async () => {
  const test = await createTestDatabase();
  try {
    const { rows } = await test.database.query(`
      SELECT role, has_function_privilege(role,'developer_read_dispatch(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int,text,text)','EXECUTE') AS dispatch,
        has_function_privilege(role,'developer_read_context(uuid,uuid,text,uuid,uuid,uuid)','EXECUTE') AS context,
        has_function_privilege(role,'developer_business_read(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,int)','EXECUTE') AS business,
        has_table_privilege(role,'developer_read_primary','INSERT') AS designate,
        has_table_privilege(role,'developer_read_grant','INSERT') AS grant_company
      FROM (VALUES ('qingdan_app'::name),('qingdan_tenant_writer'::name)) AS roles(role) ORDER BY role`);
    expect(rows).toEqual(['qingdan_app','qingdan_tenant_writer'].map(role => ({
      role, dispatch: role === 'qingdan_tenant_writer', context:false, business:false, designate:false, grant_company:false,
    })));
  } finally { await test.database.close(); }
});
