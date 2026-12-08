-- #600 W1：个人账号启停的独立授予（不复用 read / 旧后台名册 update / 员工权限）。
-- 应用角色仍不可自行写该列（admin_account 的列级 UPDATE 只有 status,version）。
ALTER TABLE admin_account ADD COLUMN can_update_customer_accounts boolean NOT NULL DEFAULT false;
