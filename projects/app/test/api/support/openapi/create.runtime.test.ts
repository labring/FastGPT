import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenApiDomainDTO, OpenApiRepository } from '@fastgpt/dal/db/repos/openApi/repo.type';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';

// 全局 setup 会预加载鉴权调用链；清理模块缓存后，生产消费者才能使用本文件的私有 Model 边界。
vi.hoisted(() => vi.resetModules());

const fixture = vi.hoisted(() => ({
  records: [] as OpenApiDomainDTO[],
  authorized: true,
  touched: [] as string[]
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: vi.fn(async (_teamId: string, fn: () => unknown) => fn())
}));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: vi.fn(async () => ({ teamId: 'team-owned', tmbId: 'member-owned' }))
}));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: async () => {
    if (!fixture.authorized) throw ERROR_ENUM.unAuthorization;
    return { teamId: 'team-owned', tmbId: 'member-owned', permission: { isOwner: true } };
  }
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({ authAppByTmbId: vi.fn() }));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const openApiOverrides: Partial<OpenApiRepository> = {
    countForCreateQuota: async () => fixture.records.length,
    create: async ({ data }) => {
      const record: OpenApiDomainDTO = {
        _id: `owned-key-${fixture.records.length}`,
        teamId: data.teamId,
        tmbId: data.tmbId,
        apiKey: data.apiKey,
        type: data.type,
        createTime: data.createTime ?? new Date(),
        lastUsedTime: data.lastUsedTime,
        appId: data.appId,
        tagIds: data.tagIds ?? [],
        authProxy: data.authProxy ?? false,
        disabled: data.disabled ?? false,
        name: data.name ?? 'Api Key',
        usagePoints: data.usagePoints ?? 0
      };
      fixture.records.push(record);
      return record;
    },
    findByApiKey: async ({ apiKey }) =>
      fixture.records.find((record) => record.apiKey === apiKey) ?? null,
    touchLastUsedTime: async ({ id }) => {
      fixture.touched.push(id);
      return true;
    }
  };
  const teamOverrides: Partial<TeamRepository> = {
    existsActiveById: async () => true
  };
  const teamMemberOverrides: Partial<TeamMemberRepository> = {
    existsActiveOrPendingLeaveByIdAndTeam: async () => true,
    existsByIdAndTeam: async () => true
  };
  const withTeam = createDalRepoContainerMock({
    actual: createDalRepoContainerMock({
      actual,
      tokenName: 'OpenApiRepository',
      overrides: openApiOverrides
    }),
    tokenName: 'TeamRepository',
    overrides: teamOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeam,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberOverrides
  });
});
vi.mock('@fastgpt/service/core/app/schema', () => ({ MongoApp: {} }));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({ addAuditLog: vi.fn() }));
vi.mock('@fastgpt/service/support/openapi/tag/service', () => ({
  openApiTagService: { validateTags: vi.fn() }
}));

import { handler } from '@/pages/api/support/openapi/create';
import { authOpenApiKey } from '@fastgpt/service/support/openapi/auth';

beforeEach(() => {
  fixture.records.length = 0;
  fixture.touched.length = 0;
  fixture.authorized = true;
  vi.stubGlobal('systemInstanceConfig', resolveSystemInstanceConfig({}));
});
afterEach(() => vi.unstubAllGlobals());

describe('API key prefix runtime consumer', () => {
  it('creates and authenticates A/B and default prefixes without invalidating previously issued credentials', async () => {
    const keys: string[] = [];
    for (const prefix of ['owned-prefix-a', 'owned-prefix-b', '   ']) {
      global.systemInstanceConfig!.site.openApiPrefix = prefix;
      const key = await handler({
        body: { name: 'owned runtime key' },
        headers: {},
        query: {}
      } as Parameters<typeof handler>[0]);
      expect(key.startsWith(`${prefix.trim() || 'fastgpt'}-`)).toBe(true);
      expect(fixture.records.at(-1)?.apiKey === key).toBe(true);
      keys.push(key);
      for (const issued of keys) {
        const auth = await authOpenApiKey({ apikey: issued });
        expect(auth.teamId).toBe('team-owned');
        expect(auth.tmbId).toBe('member-owned');
        expect(auth.apiKeyType).toBe('personal');
        expect(auth.apikey === issued).toBe(true);
      }
    }
    expect(new Set(keys).size).toBe(3);
    expect(fixture.touched).toHaveLength(6);
    await expect(authOpenApiKey({ apikey: `${keys[0]}-forged` })).rejects.toBe(
      ERROR_ENUM.unAuthApiKey
    );
  });

  it('does not create a credential when the real create handler is denied by its permission boundary', async () => {
    fixture.authorized = false;
    await expect(
      handler({
        body: { name: 'denied key' },
        headers: {},
        query: {}
      } as Parameters<typeof handler>[0])
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
    expect(fixture.records).toHaveLength(0);
  });
});
