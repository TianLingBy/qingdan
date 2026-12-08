-- #600 A1：整户（租户）开户/状态管理独立授权，与员工管理 create/update 完全分离。
-- 默认 false；应用角色没有这两列的 UPDATE（列级授权仍只有 status,version），只能受控授予。
ALTER TABLE admin_account ADD COLUMN can_create_tenants boolean NOT NULL DEFAULT false;
ALTER TABLE admin_account ADD COLUMN can_update_tenants boolean NOT NULL DEFAULT false;
