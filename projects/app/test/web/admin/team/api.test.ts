import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetTeamMembersResponseSchema } from '@fastgpt/global/openapi/admin/team/api';

const mocks = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.GET,
  POST: mocks.POST,
  PUT: mocks.PUT,
  DELETE: mocks.DELETE
}));

import { getTeamMembers } from '@/web/admin/team/api';

describe('admin team api boundary', () => {
  const teamId = '68ad85a7463006c963799a06';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns schema-valid fallback preserving teamId when pro service returns 404', async () => {
    mocks.GET.mockRejectedValueOnce({ status: 404 });

    const res = await getTeamMembers(teamId);

    expect(res).toEqual({
      members: [],
      team: { _id: teamId, name: '' }
    });
    expect(GetTeamMembersResponseSchema.safeParse(res).success).toBe(true);
    expect(mocks.GET).toHaveBeenCalledWith({
      url: '/proApi/admin/team/getTeamMembers',
      params: { teamId },
      config: {}
    });
  });
});
