import { describe, expect, it } from 'vitest';
import { parseEmployeePasswordCommand } from './employee-password-ops.js';

const TENANT = '01900000-0000-7000-8000-000000000001';
const EMPLOYEE = '01900000-0000-7000-8000-000000000022';

describe('员工临时密码运维命令解析', () => {
  it('接受单条 reset-temporary-password 命令', () => {
    const cmd = parseEmployeePasswordCommand(
      JSON.stringify({
        op: 'reset-temporary-password',
        tenantId: TENANT,
        employeeId: EMPLOYEE,
        password: 'Temp-Pass-1234',
        ttlMinutes: 30,
      }),
    );
    expect(cmd).toMatchObject({
      op: 'reset-temporary-password',
      tenantId: TENANT,
      employeeId: EMPLOYEE,
      ttlMinutes: 30,
    });
  });

  it('严格拒绝未知字段、未知 op、越界 TTL、过短/缺失密码', () => {
    const base = {
      op: 'reset-temporary-password',
      tenantId: TENANT,
      employeeId: EMPLOYEE,
      password: 'Temp-Pass-1234',
      ttlMinutes: 30,
    };
    const cases = [
      { ...base, extra: 'x' },
      { ...base, op: 'set-password' },
      { ...base, ttlMinutes: 0 },
      { ...base, ttlMinutes: 1441 },
      { ...base, password: 'short' },
      { op: 'reset-temporary-password', tenantId: TENANT, employeeId: EMPLOYEE },
      { ...base, tenantId: 'not-a-uuid' },
    ];
    for (const item of cases) {
      expect(() => parseEmployeePasswordCommand(JSON.stringify(item))).toThrow();
    }
  });

  it('解析错误的提示不回显密码', () => {
    const secret = 'Temp-Pass-1234';
    const bad = JSON.stringify({
      op: 'reset-temporary-password',
      tenantId: TENANT,
      employeeId: EMPLOYEE,
      password: secret,
      ttlMinutes: 9999,
    });
    let message = '';
    try {
      parseEmployeePasswordCommand(bad);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(secret);
  });
});
