# 员工内测密码登录（本地候选运维说明）

> 适用范围：只服务于独立开启的**员工内测**，不替代真实短信登录验收，也不开放注册。
> 默认关闭；原短信登录与开发者控制台登录不变。

## 一、开关（默认关闭）

`.env` 显式配置才开启：

```dotenv
# 默认 false；只有内测环境才设 true
EMPLOYEE_PASSWORD_LOGIN_ENABLED=false
```

- 关闭时：`GET /api/v1/auth/login-options` 返回 `{"passwordLoginEnabled":false}`，
  `POST /api/v1/auth/password/login` 与 `POST /api/v1/auth/password/change` 返回 403，
  登录页不显示密码入口。
- 开启时：登录页出现「使用内测密码登录」入口；服务端仍只接受**已授权在职员工 + 启用租户**。

## 二、为单个员工设置/重置限时临时密码（受控运维 CLI）

- 只对指定员工生效，**没有共享默认密码**；必须显式提供 8–128 位临时密码与 1–1440 分钟有效期。
- 密码**不能写在命令行参数里**（避免进进程列表/Shell 历史），从标准输入传单条 JSON；
  CLI 不回显密码或哈希，错误信息也不回显原文。
- 设置/重置会同时：写入新的 scrypt 哈希、标记「首次必须改密」、设置过期时间、
  **撤销该员工所有尚未撤销的会话**。
- 需要专用高权限运维连接 `ADMIN_OPS_DATABASE_URL`（不要用应用运行角色的 `DATABASE_URL`）。

```bash
# 推荐在交互终端里用 read -s 收集密码，避免明文进历史
read -rsp '临时密码（8-128 位）: ' TMP_PW; echo
printf '{"op":"reset-temporary-password","tenantId":"<租户 uuid>","employeeId":"<员工 uuid>","password":"%s","ttlMinutes":60}\n' "$TMP_PW" \
  | ADMIN_OPS_DATABASE_URL='postgres://<运维账号>:<口令>@<host>:5432/<库>' \
    node apps/api/dist/modules/platform/employee-password-ops.js
unset TMP_PW
```

## 三、员工使用流程（接口/页面）

1. 登录页（开关开启时）点「使用内测密码登录」；
2. 输入手机号 + 运维发的临时密码：
   - 临时密码过期/账号非在职/租户停用/密码错误 → 统一 401，不区分原因；
   - 连续失败 5 次后 15 分钟内返回 429；
3. 临时密码有效时只返回 `{"status":"password_change_required"}`，**不发业务会话**；
4. 页面切到改密表单，输入新密码（8–128 位，不能与临时密码相同）并确认；
5. 改密成功后服务端签发正常业务会话（与原短信登录同一套会话/权限/停用复检），
   旧临时密码与旧会话同时失效；
6. 以后用新密码登录即可正常进入，不再要求改密。

## 四、接口摘要

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/auth/login-options` | 公开只读，返回密码登录开关 |
| POST | `/api/v1/auth/password/login` | `{phone,password}`；返回 `ok` 或 `password_change_required` |
| POST | `/api/v1/auth/password/change` | `{phone,currentPassword,newPassword}`；成功后下发 `qingdan_session` Cookie |

## 五、安全口径

- 密码只存 `scrypt` 哈希（随机盐，参数随哈希保存），不存明文；登录审计只记 action/结果/员工或手机号，不记密码；
- 登录/改密失败不枚举手机号是否存在（未知手机号、错密码、停用员工/租户、过期临时密码返回同一错误体）；
- 复用原会话表、租户级停用锁、员工/租户在职复检与 `qingdan_session` Cookie，不新建权限体系；
- 重置/改密都会撤销旧会话；跨租户/非在职员工的运维重置会被拒绝。
