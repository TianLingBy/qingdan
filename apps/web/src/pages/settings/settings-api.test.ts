import { describe, expect, it } from 'vitest';
import { ApiClient } from '../../api/client';
import { createSettingsApi } from './settings-api';

/** 设置中心「换手机号」两个端点的请求形状（POST 路径 + body）。 */

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('settings-api 换手机号端点', () => {
  it('requestPhoneChange 打 POST /employees/me/phone/request，body 只有 phone', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      return Promise.resolve(
        jsonResponse({ phoneMasked: '138****0002', resendAfterSeconds: 60, expiresAt: '2026-12-15T10:00:00Z' }),
      );
    };
    const api = createSettingsApi(new ApiClient({ baseUrl: '/api/v1', fetchImpl }));

    await api.requestPhoneChange('13800000002');

    expect(calls[0]?.url).toBe('/api/v1/employees/me/phone/request');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ phone: '13800000002' });
  });

  it('confirmPhoneChange 打 POST /employees/me/phone/confirm，body 只有 code', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(input), init });
      return Promise.resolve(jsonResponse({ phoneMasked: '138****0002', sessionsRevoked: 2 }));
    };
    const api = createSettingsApi(new ApiClient({ baseUrl: '/api/v1', fetchImpl }));

    await api.confirmPhoneChange('123456');

    expect(calls[0]?.url).toBe('/api/v1/employees/me/phone/confirm');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ code: '123456' });
  });
});