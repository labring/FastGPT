import { setTestProLicense } from '../../../utils/instanceConfig';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import type { TrackRepository } from '@fastgpt/dal/db/repos/track/repo.type';

const mocks = vi.hoisted(() => ({
  shouldRecord: vi.fn<() => Promise<boolean>>(),
  getAppLatestVersion:
    vi.fn<() => Promise<{ nodes: Array<{ flowNodeType: string; pluginId?: string }> }>>(),
  trackCreate: vi.fn<TrackRepository['create']>(),
  trackFlushCountBatch: vi.fn<TrackRepository['flushCountBatch']>(),
  trackListTeamChatQpmCounts: vi.fn<TrackRepository['listTeamChatQpmCounts']>(),
  loggerDebug: vi.fn<(...args: unknown[]) => void>(),
  loggerWarn: vi.fn<(...args: unknown[]) => void>(),
  loggerError: vi.fn<(...args: unknown[]) => void>()
}));

vi.unmock('@fastgpt/service/common/middle/tracks/utils');

vi.mock('@fastgpt/dal/redis/caches', () => ({
  DailyActiveDedupeCache: class MockDailyActiveDedupeCache {
    shouldRecord = mocks.shouldRecord;
  }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const mockTrackRepo: TrackRepository = {
    create: mocks.trackCreate,
    flushCountBatch: mocks.trackFlushCountBatch,
    listTeamChatQpmCounts: mocks.trackListTeamChatQpmCounts
  };
  return {
    ...actual,
    injectRepo: <TRepo extends object>(token: Parameters<typeof actual.injectRepo<TRepo>>[0]) => {
      if (token.name === 'TrackRepository') {
        return mockTrackRepo;
      }
      return actual.injectRepo(token);
    }
  };
});

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => ({
    debug: mocks.loggerDebug,
    error: mocks.loggerError,
    warn: mocks.loggerWarn
  }),
  LogCategories: {
    EVENT: {
      TRACK: ['event', 'track']
    }
  }
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));

import { countTrackTimer } from '@fastgpt/service/common/middle/tracks/processor';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';

const dailyActiveData = {
  uid: 'user-1'
};

const fakeCreatedTrack = {
  _id: '000000000000000000000001',
  event: TrackEnum.login,
  data: {}
};

describe('pushTrack identity fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setTestProLicense(true);
    mocks.shouldRecord.mockResolvedValue(true);
    mocks.trackCreate.mockResolvedValue(fakeCreatedTrack);
    mocks.getAppLatestVersion.mockResolvedValue({ nodes: [] });
  });

  it('records team business events using team and member identity', async () => {
    const identity = { teamId: 'team-1', tmbId: 'member-1' };
    await pushTrack.createApp({ ...identity, type: AppTypeEnum.workflow, appId: 'app-1' });
    await pushTrack.createDataset({ ...identity, type: DatasetTypeEnum.dataset });
    await pushTrack.countAppNodes({ ...identity, appId: 'app-1' });
    await pushTrack.runSystemTool({ ...identity, toolId: 'tool-1', result: 1 });
    await pushTrack.enterpriseAuthStart({ ...identity, result: 'success' });
    await pushTrack.enterpriseAuthBenefitGrant({
      ...identity,
      standSubLevel: StandardSubLevelEnum.advanced,
      durationDay: 15,
      totalPoints: 100,
      grantedPlanCount: 1
    });

    expect(mocks.trackCreate.mock.calls.map(([params]) => params.data.event)).toEqual([
      TrackEnum.createApp,
      TrackEnum.createDataset,
      TrackEnum.appNodes,
      TrackEnum.runSystemTool,
      TrackEnum.enterpriseAuthStart,
      TrackEnum.enterpriseAuthBenefitGrant
    ]);
    for (const [params] of mocks.trackCreate.mock.calls) {
      expect(params.data).toMatchObject(identity);
      expect(params.data).not.toHaveProperty('uid');
      expect(params.data.data).not.toHaveProperty('uid');
    }
  });

  it('retains global user identity for login and daily active events', async () => {
    await pushTrack.login({ ...dailyActiveData, type: 'password' });

    expect(mocks.trackCreate.mock.calls.map(([params]) => params.data.event)).toEqual([
      TrackEnum.login,
      TrackEnum.dailyUserActive
    ]);
    for (const [params] of mocks.trackCreate.mock.calls) {
      expect(params.data).toMatchObject(dailyActiveData);
      expect(params.data).not.toHaveProperty('teamId');
      expect(params.data).not.toHaveProperty('tmbId');
      expect(params.data.data).not.toHaveProperty('teamId');
      expect(params.data.data).not.toHaveProperty('tmbId');
    }
  });

  it('retains account identity when cancellation has no team membership', async () => {
    const data = {
      userId: 'user-1',
      operatorUserId: 'user-1',
      operatorType: 'system' as const,
      requestSource: 'self' as const,
      requestedAt: new Date('2026-10-01T00:00:00.000Z'),
      scheduledCancelAt: new Date('2026-10-16T00:00:00.000Z'),
      finalizedAt: new Date('2026-10-16T00:00:00.000Z')
    };
    await pushTrack.accountCancellationFinalizeSuccess({ uid: 'user-1', ...data });

    expect(mocks.trackCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        event: TrackEnum.accountCancellationFinalizeSuccess,
        uid: 'user-1',
        data
      }
    });
  });
});

describe('pushTrack.dailyUserActive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-24T23:59:59.000Z'));
    setTestProLicense(true);
    mocks.shouldRecord.mockResolvedValue(true);
    mocks.trackCreate.mockResolvedValue(fakeCreatedTrack);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('claims the UTC date before recording the first daily active event', async () => {
    await pushTrack.dailyUserActive(dailyActiveData);

    expect(mocks.shouldRecord).toHaveBeenCalledWith({
      uid: 'user-1',
      date: '2026-07-24'
    });
    expect(mocks.trackCreate).toHaveBeenCalledWith({
      data: {
        event: TrackEnum.dailyUserActive,
        uid: 'user-1',
        data: {}
      }
    });
  });

  it('skips Mongo tracking when another request already claimed the daily key', async () => {
    mocks.shouldRecord.mockResolvedValue(false);

    await expect(pushTrack.dailyUserActive(dailyActiveData)).resolves.toBeUndefined();

    expect(mocks.trackCreate).not.toHaveBeenCalled();
  });

  it('keeps the existing plus-edition guard after claiming the key', async () => {
    setTestProLicense(false);

    await pushTrack.dailyUserActive(dailyActiveData);

    expect(mocks.shouldRecord).toHaveBeenCalledOnce();
    expect(mocks.trackCreate).not.toHaveBeenCalled();
  });

  it('preserves propagation of asynchronous Mongo tracking failures', async () => {
    const error = new Error('mongo unavailable');
    mocks.trackCreate.mockRejectedValue(error);

    await expect(pushTrack.dailyUserActive(dailyActiveData)).rejects.toBe(error);

    expect(mocks.loggerError).not.toHaveBeenCalled();
  });
});

describe('pushTrack.workflowBuilder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setTestProLicense(true);
    mocks.trackCreate.mockResolvedValue(fakeCreatedTrack);
  });

  it('stores authenticated ownership and only app/chat data', async () => {
    await pushTrack.workflowBuilder({
      teamId: 'team-1',
      tmbId: 'member-1',
      appId: 'app-1',
      chatId: 'chat-1',
      event: TrackEnum.workflowBuilderResultReady
    });
    expect(mocks.trackCreate).toHaveBeenCalledWith({
      data: {
        event: TrackEnum.workflowBuilderResultReady,
        teamId: 'team-1',
        tmbId: 'member-1',
        data: { appId: 'app-1', chatId: 'chat-1' }
      }
    });
  });

  it('skips non-plus and isolates synchronous and asynchronous database failures', async () => {
    setTestProLicense(false);
    await pushTrack.workflowBuilder({
      teamId: 'team-1',
      tmbId: 'member-1',
      appId: 'app-1',
      chatId: 'chat-1',
      event: TrackEnum.workflowBuilderResultReady
    });
    expect(mocks.trackCreate).not.toHaveBeenCalled();
    setTestProLicense(true);
    mocks.trackCreate.mockRejectedValueOnce(new Error('db failed'));
    await expect(
      pushTrack.workflowBuilder({
        teamId: 'team-1',
        tmbId: 'member-1',
        appId: 'app-1',
        chatId: 'chat-1',
        event: TrackEnum.workflowBuilderResultReady
      })
    ).resolves.toBeUndefined();
    mocks.trackCreate.mockImplementationOnce(() => {
      throw new Error('sync db failed');
    });
    await expect(
      pushTrack.workflowBuilder({
        teamId: 'team-1',
        tmbId: 'member-1',
        appId: 'app-1',
        chatId: 'chat-1',
        event: TrackEnum.workflowBuilderResultReady
      })
    ).resolves.toBeUndefined();
    expect(mocks.loggerWarn).toHaveBeenCalledTimes(2);
  });
});

describe('pushTrack.datasetSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.countTrackQueue = new Map();
    setTestProLicense(true);
    mocks.trackFlushCountBatch.mockResolvedValue(undefined);
  });

  it('trims teamId/datasetIds and ignores blank inputs across datasetSearch and teamChatQPM', async () => {
    pushTrack.datasetSearch({
      teamId: '   ',
      datasetIds: ['dataset-ignored']
    });
    pushTrack.datasetSearch({
      teamId: ' team-1 ',
      datasetIds: ['', '   ', 'dataset-1', ' dataset-2 ']
    });
    pushTrack.teamChatQPM({ teamId: '   ' });
    pushTrack.teamChatQPM({ teamId: ' team-2 ' });

    await countTrackTimer();

    expect(mocks.trackFlushCountBatch).toHaveBeenCalledTimes(1);
    const items = mocks.trackFlushCountBatch.mock.calls[0]?.[0]?.items ?? [];
    expect(items).toMatchObject([
      { event: TrackEnum.datasetSearch, teamId: 'team-1', datasetId: 'dataset-1', count: 1 },
      { event: TrackEnum.datasetSearch, teamId: 'team-1', datasetId: 'dataset-2', count: 1 },
      { event: TrackEnum.teamChatQPM, teamId: 'team-2', count: 1 }
    ]);
  });

  it('isolates malformed queued entries in countTrackTimer instead of dropping valid items in the same 5s window', async () => {
    global.countTrackQueue.set('poisoned-entry', {
      event: TrackEnum.datasetSearch,
      count: 0,
      data: { teamId: '   ', datasetId: '' }
    });
    pushTrack.teamChatQPM({ teamId: 'team-healthy' });

    await countTrackTimer();

    expect(mocks.trackFlushCountBatch).toHaveBeenCalledTimes(1);
    expect(mocks.trackFlushCountBatch.mock.calls[0]?.[0]?.items).toMatchObject([
      { event: TrackEnum.teamChatQPM, teamId: 'team-healthy', count: 1 }
    ]);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'Dropped invalid count track batch item',
      expect.objectContaining({ event: TrackEnum.datasetSearch })
    );
  });
});
