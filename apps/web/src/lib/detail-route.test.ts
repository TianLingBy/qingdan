import { describe, expect, it } from 'vitest';
import { detailIdFromLocation } from './detail-route';

describe('单据详情深链', () => {
  it('从当前 URL 读取 id，库存流水可直达来源原单抽屉', () => {
    expect(detailIdFromLocation('?id=SALE-0007')).toBe('SALE-0007');
    expect(detailIdFromLocation('?batchId=batch-1')).toBeNull();
    expect(detailIdFromLocation('')).toBeNull();
  });
});
