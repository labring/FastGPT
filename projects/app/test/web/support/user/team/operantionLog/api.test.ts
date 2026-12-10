import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';

const mocks = vi.hoisted(() => ({
  post: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  POST: mocks.post
}));

import { getOperationLogs } from '@/web/support/user/team/operantionLog/api';

describe('team audit getOperationLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes cross-version unknown events, scopes, and resources at the HTTP read boundary without fabricating missing scope', async () => {
    const objectId = '68ad85a7463006c963799a05';
    mocks.post.mockResolvedValue({
      total: 2,
      list: [
        {
          _id: '68ad85a7463006c963799a10',
          sourceMember: { name: 'Alice', status: 'future_status' },
          transferTargetMember: { name: 'Target', status: 'waiting' },
          scope: 'future_scope',
          event: 'FUTURE_TEAM_EVENT',
          timestamp: '2026-12-10T04:00:00.000Z',
          resources: [
            {
              type: 'futureWidget',
              id: objectId,
              name: 'Future Widget',
              currentType: 'futureCurrent'
            },
            {
              type: AuditResourceTypeEnum.collection,
              id: objectId,
              datasetId: objectId,
              name: 'guide.pdf',
              collectionType: 'future_collection_type'
            }
          ],
          metadata: { note: 'kept' }
        },
        {
          _id: '68ad85a7463006c963799a11',
          sourceMember: { name: 'Bob', status: 'active' },
          scope: null,
          event: AuditEventEnum.LOGIN,
          timestamp: '2026-12-10T04:01:00.000Z',
          resources: null,
          metadata: {}
        }
      ]
    });

    const params = {
      dateStart: '2026-12-01T00:00:00.000Z',
      dateEnd: '2026-12-10T23:59:59.999Z',
      pageNum: 1,
      pageSize: 20
    };
    const result = await getOperationLogs(params);

    expect(mocks.post).toHaveBeenCalledWith({
      url: '/proApi/support/user/team/audit/list',
      data: params
    });
    expect(result.list[0]).toMatchObject({
      sourceMember: { name: 'Alice', status: UNKNOWN_ENUM_VALUE },
      transferTargetMember: { name: 'Target', status: UNKNOWN_ENUM_VALUE },
      scope: UNKNOWN_ENUM_VALUE,
      event: UNKNOWN_ENUM_VALUE,
      resources: [
        { type: UNKNOWN_ENUM_VALUE, id: objectId, name: 'Future Widget' },
        {
          type: AuditResourceTypeEnum.collection,
          id: objectId,
          datasetId: objectId,
          name: 'guide.pdf'
        }
      ],
      metadata: { note: 'kept' }
    });
    expect(result.list[1]).not.toHaveProperty('scope');
    expect(result.list[1]).not.toHaveProperty('resources');
    expect(result.list[1].event).toBe(AuditEventEnum.LOGIN);
  });
});
