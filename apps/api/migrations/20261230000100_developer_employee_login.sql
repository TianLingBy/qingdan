-- #659 第三阶段：员工登录状态与成功登录记录读取权限（只读、developer-only）。
--
-- 边界：
--   * admin_account 新增 can_read_employee_login 默认 false，仅受控运维 CLI grant-scope 可显式授予；
--     受控预置主账号经既有显式授权循环获得，其他账号（含七个子账号）默认没有；
--   * qingdan_app 仍只有 admin_account 的 SELECT 与列级 UPDATE(status,version)，不能自行改授权列；
--   * session 增加 (tenant_id, employee_id, issued_at DESC, id DESC) 索引，支撑按户按员工
--     按签发时间查询最近真实成功登录记录；不改变员工登录/会话语义，不改 RLS。
-- 原迁移不改，前向 only。

ALTER TABLE admin_account ADD COLUMN can_read_employee_login boolean NOT NULL DEFAULT false;

CREATE INDEX session_tenant_employee_issued_idx
  ON session (tenant_id, employee_id, issued_at DESC, id DESC);
