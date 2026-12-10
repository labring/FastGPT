import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';

const mocks = vi.hoisted(() => ({
  post: vi.fn()
}));

vi.mock('@/web/admin/common/request', () => ({
  POST: mocks.post
}));

import { getOperationLogs } from '@/web/admin/system/audit/api';

describe('admin system audit getOperationLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes cross-version unknown events and resources at the HTTP read boundary', async () => {
    const objectId = '68ad85a7463006c963799a05';
    mocks.post.mockResolvedValue({
      total: 2,
      list: [
        {
          _id: '68ad85a7463006c963799a10',
          sourceMember: { name: 'Root', status: 'active' },
          event: 'FUTURE_ADMIN_EVENT',
          timestamp: '2026-12-10T04:00:00.000Z',
          resources: [
            {
              type: 'futureAdminResource',
              id: objectId,
              name: 'Future Target',
              currentType: 'futureCurrent'
            }
          ],
          metadata: { reason: 'rollout' }
        },
        {
          _id: '68ad85a7463006c963799a11',
          sourceMember: { name: 'Root', status: 'active' },
          event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
          timestamp: '2026-12-10T04:01:00.000Z',
          resources: [
            {
              type: AuditResourceTypeEnum.team,
              id: objectId,
              name: 'Core Team'
            }
          ],
          metadata: {}
        }
      ]
    });

    const result = await getOperationLogs({ pageNum: 1, pageSize: 20 });

    expect(mocks.post).toHaveBeenCalledWith({
      url: '/proApi/admin/system/audit/list',
      data: { pageNum: 1, pageSize: 20 }
    });
    expect(result.total).toBe(2);
    expect(result.list[0]).toMatchObject({
      event: UNKNOWN_ENUM_VALUE,
      timestamp: '2026-12-10T04:00:00.000Z',
      resources: [{ type: UNKNOWN_ENUM_VALUE, id: objectId, name: 'Future Target' }],
      metadata: { reason: 'rollout' }
    });
    expect(result.list[1]).toMatchObject({
      event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
      resources: [{ type: AuditResourceTypeEnum.team, id: objectId, name: 'Core Team' }]
    });
  });
});
