-- #600 B1：整户（tenant）暂停/恢复需要乐观锁版本。
-- 存量行回填 1；正整数约束保证 If-Match 语义不会出现 0 或负数。
-- 现有代码里没有其它 UPDATE tenant 入口；后续整户写操作（B3）必须 version = version + 1，
-- 并基于本列做 If-Match（本单只加列与只读查询，不写整户状态）。
ALTER TABLE tenant ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
