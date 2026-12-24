import { describe, expect, it } from 'vitest';
import type { Principal } from '../auth/principal.js';
import { maskHandlerId, maskHandlerIdInPage } from './handler-mask.js';

function principalOf(actorId: string, canViewHandler: boolean): Principal {
  return {
    actorType: 'employee',
    actorId,
    tenantId: 't1',
    employeeId: actorId,
    credentialId: 'c1',
    companyIds: ['co1'],
    scope: [],
    isOwner: false,
    canViewHandler,
    source: 'web',
    credentialType: 'session',
    sessionRenewed: false,
  };
}

describe('handlerMask', () => {
  it('无 view_handler 时隐藏他人的经手人，但保留经手人自己的 id（D106）', () => {
    const other = principalOf('me', false);
    expect(maskHandlerId({ id: '1', handlerId: 'someone-else' }, other).handlerId).toBeNull();
    expect(maskHandlerId({ id: '1', handlerId: null }, other).handlerId).toBeNull();
    expect(maskHandlerId({ id: '1', handlerId: 'me' }, other).handlerId).toBe('me');
  });

  it('有 view_handler 时全部保留；列表脱敏逐条按同一规则', () => {
    const viewer = principalOf('me', true);
    expect(maskHandlerId({ id: '1', handlerId: 'someone-else' }, viewer).handlerId).toBe(
      'someone-else',
    );

    const plain = principalOf('me', false);
    const page = maskHandlerIdInPage(
      {
        items: [
          { id: '1', handlerId: 'me' },
          { id: '2', handlerId: 'someone-else' },
        ],
        nextCursor: null,
      },
      plain,
    );
    expect(page.items.map((item) => item.handlerId)).toEqual(['me', null]);
  });
});
