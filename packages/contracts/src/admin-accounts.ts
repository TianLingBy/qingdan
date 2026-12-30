import { z } from 'zod';
import { PageQuerySchema, pageSchema } from './pagination.js';
import { defineRoute } from './registry.js';
import { DEVELOPER_STEP_UP_REQUEST_HEADERS } from './http.js';

const phone = z.string().regex(/^1\d{10}$/);
const status = z.enum(['active', 'disabled']);
export const AdminSendCodeInputSchema = z.object({ phone }).strict();
export const AdminLoginInputSchema = z.object({ phone, code: z.string().regex(/^\d{6}$/) }).strict();
export const AdminAccountCreateInputSchema = z.object({ name: z.string().trim().min(1).max(20), phone }).strict();
export const AdminAccountStatusInputSchema = z.object({ status }).strict();
export const AdminAccountCapabilitiesSchema = z
  .object({
    canViewPermissions: z.boolean(),
    canManageStatus: z.boolean(),
    canConfigureEmployeePasswordGrant: z.boolean(),
  })
  .strict();
export const AdminAccountSchema = z.object({
  id: z.string().uuid(), name: z.string(), phone: z.string().regex(/^\d{3}\*{4}\d{4}$/),
  status, createdAt: z.string().datetime(), version: z.number().int().positive(),
  capabilities: AdminAccountCapabilitiesSchema,
}).strict();
export const AdminAccountPageSchema = pageSchema(AdminAccountSchema);
export const AdminIdentitySchema = z.object({
  id: z.string().uuid(), name: z.string(),
  scopes: z.array(z.enum(['api_integration.read', 'api_integration.create', 'api_integration.update', 'developer_customer_accounts.read', 'developer_customer_accounts.create', 'developer_customer_accounts.update', 'developer_tenants.create', 'developer_tenants.update', 'developer_access.read', 'developer_access.update', 'developer_employee_login.read', 'developer_employee_password.update', 'developer_overview.read', 'developer_audit.read', 'developer_business.read'])),
});
export const DeveloperPasswordLoginOptionsSchema = z.object({ passwordLoginEnabled: z.boolean() });
export const DeveloperPasswordLoginInputSchema = z
  .object({ phone, password: z.string().min(1).max(128) })
  .strict();
export const DEVELOPER_AUTH_NEXT_STATUSES = [
  'password_change_required',
  'enrollment_required',
  'totp_required',
] as const;
export const DeveloperMfaNextStatusSchema = z.enum(DEVELOPER_AUTH_NEXT_STATUSES);
export const DeveloperMfaNextSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('password_change_required') }).strict(),
  z.object({ status: z.literal('enrollment_required') }).strict(),
  z.object({ status: z.literal('totp_required') }).strict(),
]);
export type DeveloperMfaNextStatus = z.infer<typeof DeveloperMfaNextStatusSchema>;
export type DeveloperMfaNext = z.infer<typeof DeveloperMfaNextSchema>;
export const DeveloperPasswordChangeInputSchema = z
  .object({
    newPassword: z.string().min(8).max(128),
  })
  .strict();
export const DeveloperPasswordLoginOutputSchema = DeveloperMfaNextSchema;
export const DeveloperPasswordChangeOutputSchema = DeveloperMfaNextSchema;

const consoleRoute = { module: 'developer', domain: 'api_integration', ai: { policy: 'forbid' } } as const;
const auth = '/api/v1/developer/auth';
const directory = '/api/v1/admin-accounts';
export const ADMIN_ACCOUNT_ROUTES = [
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.code', method: 'POST',
    path: auth + '/code', action: 'read', publicAccess: true, audit: { kind: 'write' },
    summary: '发送开发者后台短信验证码（仅独立名册）', request: { body: AdminSendCodeInputSchema },
    response: { status: 200, schema: z.object({ sent: z.literal(true) }) } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.login', method: 'POST',
    path: auth + '/login', action: 'read', publicAccess: true, audit: { kind: 'write' },
    summary: '短信登录开发者后台（只签发独立 Cookie）', request: { body: AdminLoginInputSchema },
    response: { status: 200, schema: AdminIdentitySchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.password_options', method: 'GET',
    path: auth + '/login-options', action: 'read', publicAccess: true, audit: { kind: 'none' },
    summary: '开发者内测密码登录开关', response: { status: 200, schema: DeveloperPasswordLoginOptionsSchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.password_login', method: 'POST',
    path: auth + '/password/login', action: 'read', publicAccess: true, audit: { kind: 'write' },
    summary: '开发者密码登录第一步（只返回首改/绑定验证器/动态码下一步，不直接签发会话）',
    request: { body: DeveloperPasswordLoginInputSchema },
    response: { status: 200, schema: DeveloperPasswordLoginOutputSchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.password_change', method: 'POST',
    path: auth + '/password/change', action: 'read', publicAccess: true, audit: { kind: 'write' },
    summary: '开发者密码首次/重置后强改（只轮换挑战并返回下一步，不直接签发会话）',
    request: { body: DeveloperPasswordChangeInputSchema },
    response: { status: 200, schema: DeveloperPasswordChangeOutputSchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.me', method: 'GET',
    path: auth + '/me', action: 'read', summary: '当前开发者会话身份',
    response: { status: 200, schema: AdminIdentitySchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_auth.logout', method: 'POST',
    path: auth + '/logout', action: 'read', audit: {kind: 'write'}, summary: '注销当前开发者后台会话',
    response: { status: 200, schema: z.object({ ok: z.literal(true) }) } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_account.list', method: 'GET',
    path: directory, action: 'read', audit: { kind: 'sensitive-read' }, summary: '平台开发者管理员名册（分页、手机号掩码）',
    request: { query: PageQuerySchema }, response: { status: 200, schema: AdminAccountPageSchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_account.create', method: 'POST',
    path: directory, action: 'create', audit: { kind: 'write' }, summary: '创建默认只读的开发者管理员账号',
    request: { body: AdminAccountCreateInputSchema, headers: DEVELOPER_STEP_UP_REQUEST_HEADERS },
    response: { status: 201, schema: AdminAccountSchema } }),
  defineRoute({ ...consoleRoute, operationId: 'api_integration.admin_account.update', method: 'PATCH',
    path: directory + '/{id}', action: 'update', audit: { kind: 'write' }, requiresIfMatch: true,
    summary: '启用或停用开发者管理员账号',
    request: { body: AdminAccountStatusInputSchema, headers: DEVELOPER_STEP_UP_REQUEST_HEADERS },
    response: { status: 200, schema: AdminAccountSchema } }),
];
