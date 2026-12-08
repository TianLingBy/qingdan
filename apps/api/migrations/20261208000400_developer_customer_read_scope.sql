-- #600 B2b-1：轻单客户账号的开发者读权限独立列，默认不授予。
-- 现有 GRANT 只给 qingdan_app：SELECT、INSERT(id,name,phone)、UPDATE(status,version)。
-- 本列刻意不进 UPDATE 列清单：应用进程/普通后台人员不能自行提权，只能由受控运维连接
-- （隔离 fixture 或后续受控授权 CLI）写入；员工域预设/全域授权不派生本列。
ALTER TABLE admin_account ADD COLUMN can_read_customer_accounts boolean NOT NULL DEFAULT false;
