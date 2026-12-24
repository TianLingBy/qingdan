import { describe, expect, it } from 'vitest';
import { loadConfig, testConfig } from './config.js';

describe('开发者内测密码登录开关', () => {
  it('默认关闭，且与员工密码开关相互独立', () => {
    expect(loadConfig({}).developerPasswordLoginEnabled).toBe(false);
    expect(loadConfig({ DEVELOPER_PASSWORD_LOGIN_ENABLED: '' }).developerPasswordLoginEnabled).toBe(false);
    expect(loadConfig({ DEVELOPER_PASSWORD_LOGIN_ENABLED: 'false' }).developerPasswordLoginEnabled).toBe(false);
    expect(testConfig().developerPasswordLoginEnabled).toBe(false);

    expect(loadConfig({ EMPLOYEE_PASSWORD_LOGIN_ENABLED: 'true' }).developerPasswordLoginEnabled).toBe(false);
    expect(loadConfig({ DEVELOPER_PASSWORD_LOGIN_ENABLED: 'true' }).employeePasswordLoginEnabled).toBe(false);
  });

  it('只有显式开启才为 true', () => {
    expect(loadConfig({ DEVELOPER_PASSWORD_LOGIN_ENABLED: 'true' }).developerPasswordLoginEnabled).toBe(true);
    expect(loadConfig({ DEVELOPER_PASSWORD_LOGIN_ENABLED: '1' }).developerPasswordLoginEnabled).toBe(true);
    expect(testConfig({ developerPasswordLoginEnabled: true }).developerPasswordLoginEnabled).toBe(true);
  });
});
