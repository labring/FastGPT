import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import { UserError } from '@fastgpt/global/common/error/utils';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const fixture = vi.hoisted(() => ({
  last: new Map<string, Date>(),
  allowedCalls: [] as Array<{ field: string; id: string; cutoff: Date }>,
  touch: vi.fn(),
  teamRepoOverrides: {} as Partial<TeamRepository>
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/collection/auth', () => ({
  resolveReadableCollectionIds: async () => undefined
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: async () => ({
    teamId: 'team-owned',
    tmbId: 'member-owned',
    dataset: {
      teamId: 'team-owned',
      _id: '68ad85a7463006c963799a05',
      name: 'owned',
      type: 'dataset'
    }
  })
}));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: async () => ({ teamId: 'team-owned' })
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamRepository',
    overrides: fixture.teamRepoOverrides
  });
});
vi.mock('@fastgpt/service/support/user/team/utils', () => ({ getTeamMemberMap: vi.fn() }));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: vi.fn(),
  getI18nDatasetType: vi.fn()
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/member', () => ({
  assertMemberRateLimit: vi.fn(),
  MemberRateLimitPolicy: { ExportDataset: 'export' }
}));
import exportLimit from '@/pages/api/core/dataset/exportAll/getDownloadTicket';
import syncLimit from '@/pages/api/support/user/team/limit/webSyncLimit';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T12:00:00Z'));
  vi.clearAllMocks();
  resetDalRepoOverrides(fixture.teamRepoOverrides);
  fixture.last.clear();
  fixture.allowedCalls.length = 0;
  vi.stubGlobal('systemInstanceConfig', resolveSystemInstanceConfig({}));
  fixture.teamRepoOverrides.touchExportDatasetLimitById = fixture.touch;
  fixture.teamRepoOverrides.touchWebSyncLimitById = fixture.touch;
  fixture.teamRepoOverrides.isExportDatasetLimitAllowed = vi.fn(async ({ id, cutoff }) => {
    const field = 'limit.lastExportDatasetTime';
    fixture.allowedCalls.push({ field, id, cutoff });
    const last = fixture.last.get(field);
    return !last || last <= cutoff;
  });
  fixture.teamRepoOverrides.isWebSyncLimitAllowed = vi.fn(async ({ id, cutoff }) => {
    const field = 'limit.lastWebsiteSyncTime';
    fixture.allowedCalls.push({ field, id, cutoff });
    const last = fixture.last.get(field);
    return !last || last <= cutoff;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetDalRepoOverrides(fixture.teamRepoOverrides);
});

describe('team cooldown APIs consume current resource configuration', () => {
  it.each([
    ['exportDatasetLimitMinutes', 'limit.lastExportDatasetTime', exportLimit],
    ['websiteSyncLimitMinuted', 'limit.lastWebsiteSyncTime', syncLimit]
  ] as const)(
    '%s drives the real check, including zero and the inclusive cooldown boundary',
    async (field, timestamp, handler) => {
      const req = {
        method: 'POST',
        body: { datasetId: '68ad85a7463006c963799a05' },
        query: {},
        headers: {}
      };
      const invoke = async (): Promise<void> => {
        const result = await Reflect.apply(handler, undefined, [req, {}]);
        if (handler === exportLimit) expect(result).toHaveProperty('ticket');
      };
      const resource = global.systemInstanceConfig!.resource;
      for (const minutes of [0, 2, 5]) {
        resource[field] = minutes;
        fixture.last.set(timestamp, new Date(Date.now() - 60_000));
        if (minutes === 0) await expect(invoke()).resolves.toBeUndefined();
        else {
          await expect(invoke()).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof UserError && error.message.includes(`${minutes} 分钟`)
          );
        }
        const call = fixture.allowedCalls.at(-1)!;
        expect(call.field).toBe(timestamp);
        expect(call.id).toBe('team-owned');
        expect(call.cutoff.getTime()).toBe(Date.now() - minutes * 60_000);

        fixture.last.set(timestamp, new Date(Date.now() - minutes * 60_000));
        await expect(invoke()).resolves.toBeUndefined();
        fixture.last.set(timestamp, new Date(Date.now() - minutes * 60_000 + 1));
        await expect(invoke()).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof UserError && error.message.includes(`${minutes} 分钟`)
        );
      }
      expect(fixture.touch).not.toHaveBeenCalled();
    }
  );
});
