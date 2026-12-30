import { describe, expect, it } from 'vitest';
import {
  DEVELOPER_INTERACTION_HEADER,
  DEVELOPER_INTERACTION_MANUAL,
  developerInteractionHeaders,
} from './developer-interaction';

describe('developer-interaction 手动请求头契约', () => {
  it('仅显式 manual 返回精确请求头；未标记/自动请求永不发送', () => {
    expect(DEVELOPER_INTERACTION_HEADER).toBe('X-Developer-Interaction');
    expect(DEVELOPER_INTERACTION_MANUAL).toBe('manual');
    expect(developerInteractionHeaders('manual')).toEqual({ 'X-Developer-Interaction': 'manual' });
    expect(developerInteractionHeaders(undefined)).toEqual({});
    expect(developerInteractionHeaders('auto' as never)).toEqual({});
  });
});
