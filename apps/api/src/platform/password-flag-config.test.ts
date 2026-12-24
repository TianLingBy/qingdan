import { describe, expect, it } from 'vitest';
import { loadConfig, testConfig } from './config.js';

describe('员工内测密码登录开关', () => {
  it('默认关闭（环境变量不配、空串都关闭）', () => {
    expect(loadConfig({}).employeePasswordLoginEnabled).toBe(false);
    expect(loadConfig({ EMPLOYEE_PASSWORD_LOGIN_ENABLED: '' }).employeePasswordLoginEnabled).toBe(false);
    expect(loadConfig({ EMPLOYEE_PASSWORD_LOGIN_ENABLED: 'false' }).employeePasswordLoginEnabled).toBe(false);
    expect(testConfig().employeePasswordLoginEnabled).toBe(false);
  });

  it('只有显式开启才为 true', () => {
    expect(loadConfig({ EMPLOYEE_PASSWORD_LOGIN_ENABLED: 'true' }).employeePasswordLoginEnabled).toBe(true);
    expect(testConfig({ employeePasswordLoginEnabled: true }).employeePasswordLoginEnabled).toBe(true);
  });
});
