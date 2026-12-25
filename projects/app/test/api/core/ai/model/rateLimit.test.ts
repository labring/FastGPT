import { getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamModelCreateRoleVal } from '@fastgpt/global/support/permission/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { insertAIModelRawDoc } from '@test/utils/aiModelFixture';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig,
  setTestLicenseActive
} from '@test/utils/instanceConfigSnapshot';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  searchChannelLogs: vi.fn(),
  resolveChannelObservabilityScope: vi.fn(),
  resolveChannelForOperation: vi.fn(),
  testModelConnection: vi.fn(),
  replaceTeamModelReferences: vi.fn(),
  createChannel: vi.fn(),
  updateChannelStatus: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/channel/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/channel/service')>()),
  createChannel: mocks.createChannel,
  updateChannelStatus: mocks.updateChannelStatus
}));

vi.mock('@fastgpt/service/core/ai/model/channel/observability', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/model/channel/observability')
  >()),
  searchChannelLogs: mocks.searchChannelLogs
}));
vi.mock('@fastgpt/service/core/ai/model/channel/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/channel/resolve')>()),
  resolveChannelObservabilityScope: mocks.resolveChannelObservabilityScope,
  resolveChannelForOperation: mocks.resolveChannelForOperation
}));
vi.mock('@fastgpt/service/core/ai/model/test', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/test')>()),
  testModelConnection: mocks.testModelConnection
}));
vi.mock('@/service/core/ai/model/references/replace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/service/core/ai/model/references/replace')>()),
  replaceTeamModelReferences: mocks.replaceTeamModelReferences
}));

import createChannelApi from '@/pages/api/core/ai/model/channel/create';
import getChannelLogsApi from '@/pages/api/core/ai/model/channel/logs';
import updateChannelStatusApi from '@/pages/api/core/ai/model/channel/status';
import replaceReferencesApi from '@/pages/api/core/ai/model/references/replace';
import testModelApi from '@/pages/api/core/ai/model/test';

const logsQueryBase = {
  startTimestamp: '1787500800000',
  endTimestamp: '1787673599999',
  pageSize: '20'
};

describe('model management API member-level rate limits', () => {
  beforeEach(async () => {
    // 内存 Redis 用 Date.now() 判断窗口过期。仅固定日期，让数据库和请求的异步计时正常运行。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    await getRedisRuntime().getCommandConnection().flushdb();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    setTestLicenseActive(true);
    getTestInstanceConfig().feature.enableTeamModel = true;
    mocks.searchChannelLogs.mockResolvedValue({ total: 0, list: [] });
    mocks.resolveChannelObservabilityScope.mockResolvedValue({ groupId: 'team-group' });
    mocks.resolveChannelForOperation.mockResolvedValue({ id: 1 });
    mocks.testModelConnection.mockResolvedValue(undefined);
    mocks.replaceTeamModelReferences.mockResolvedValue({ completed: true });
    mocks.createChannel.mockResolvedValue({ id: 99 });
    mocks.updateChannelStatus.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces QPS=2 per member on team channel log queries and isolates distinct members in the same team', async () => {
    const {
      owner,
      members: [memberB]
    } = await getFakeUsers(1);
    await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
      resourceType: PerResourceTypeEnum.team,
      teamId: owner.teamId,
      collaborator: { tmbId: memberB.tmbId },
      permission: TeamModelCreateRoleVal
    });

    const query = { ...logsQueryBase, channelType: 'team' };
    const first = await Call(getChannelLogsApi, { auth: owner, method: 'GET', query });
    const second = await Call(getChannelLogsApi, { auth: owner, method: 'GET', query });
    const third = await Call(getChannelLogsApi, { auth: owner, method: 'GET', query });
    const otherMember = await Call(getChannelLogsApi, { auth: memberB, method: 'GET', query });

    expect(first.code).toBe(200);
    expect(second.code).toBe(200);
    expect(third.error).toBe(ERROR_ENUM.tooManyRequest);
    expect(otherMember.code).toBe(200);
    expect(mocks.searchChannelLogs).toHaveBeenCalledTimes(3);
  });

  it('enforces QPS=2 on admin log queries, keeps unauthorized calls from consuming quota, and isolates query/mutate buckets', async () => {
    const { owner } = await getFakeUsers(1);
    const root = await getRootUser();
    const systemQuery = { ...logsQueryBase, channelType: 'system' };

    const denied = await Call(getChannelLogsApi, {
      auth: owner,
      method: 'GET',
      query: systemQuery
    });
    expect(denied.error).toBe(ModelErrEnum.rootOnlyPermit);

    const first = await Call(getChannelLogsApi, { auth: root, method: 'GET', query: systemQuery });
    const second = await Call(getChannelLogsApi, { auth: root, method: 'GET', query: systemQuery });
    const third = await Call(getChannelLogsApi, { auth: root, method: 'GET', query: systemQuery });
    expect(first.code).toBe(200);
    expect(second.code).toBe(200);
    expect(third.error).toBe(ERROR_ENUM.tooManyRequest);

    // Exhausting ModelManageQuery does not block ModelManageMutate for the same member.
    const mutateRes = await Call(replaceReferencesApi, {
      auth: root,
      method: 'POST',
      body: {
        mode: 'specific',
        replacements: [
          { sourceModelId: '68ee0bd23d17260b7829b131', targetModelId: '68ee0bd23d17260b7829b132' }
        ]
      }
    });
    expect(mutateRes.code).toBe(200);
  });

  it('enforces QPS=5 independently on /api/core/ai/model/test across POST draft and GET installed tests', async () => {
    const root = await getRootUser();
    const installedModel = await insertAIModelRawDoc({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'gpt-4o-mini',
      name: 'GPT-4o Mini',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { maxContext: 16000, maxResponse: 4000, quoteMaxToken: 8000 }
    });
    await runInTransaction(
      (tx) =>
        injectRepo(AIModelCatalogRepoToken).incrementRevision({
          scope: { scope: ModelScopeEnum.system },
          tx
        }),
      { repos: [AIModelCatalogRepoToken] }
    );

    const draftBody = {
      channelType: 'system',
      channelId: 1,
      modelData: {
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'gpt-4o-mini',
        name: 'GPT-4o Mini',
        scope: ModelScopeEnum.system,
        isActive: true,
        config: { maxContext: 16000, maxResponse: 4000, quoteMaxToken: 8000 }
      }
    };

    const windowStart = Date.now();
    for (let i = 0; i < 3; i++) {
      const res = await Call(testModelApi, { auth: root, method: 'POST', body: draftBody });
      expect(res.code).toBe(200);
    }

    const testInstalledModel = () =>
      Call(testModelApi, {
        auth: root,
        method: 'GET',
        query: { modelId: String(installedModel._id), channelType: 'system', channelId: '1' }
      });
    for (let i = 0; i < 2; i++) {
      const res = await testInstalledModel();
      expect(res.code).toBe(200);
    }

    vi.setSystemTime(windowStart + 999);
    const sixth = await testInstalledModel();
    expect(sixth.error).toBe(ERROR_ENUM.tooManyRequest);
    expect(mocks.testModelConnection).toHaveBeenCalledTimes(5);

    vi.setSystemTime(windowStart + 1001);
    const nextWindow = await testInstalledModel();
    expect(nextWindow.code).toBe(200);
    expect(mocks.testModelConnection).toHaveBeenCalledTimes(6);
  });

  it('blocks team channel creation and model testing when commercial plan lacks teamModelRequestsPerMinute while keeping disable and log reads available', async () => {
    const { owner } = await getFakeUsers(1);
    const basePlan = {
      price: 0,
      totalPoints: 100,
      maxTeamMember: 5,
      maxAppAmount: 10,
      maxDatasetAmount: 10,
      maxDatasetSize: 100,
      chatHistoryStoreDuration: 30,
      requestsPerMinute: 60
    };
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        free: { ...basePlan, teamModelRequestsPerMinute: 0 }
      }
    };

    const createBlocked = await Call(createChannelApi, {
      auth: owner,
      method: 'POST',
      body: {
        channelType: 'team',
        name: 'Team OpenAI',
        type: 1,
        key: 'sk-test',
        models: ['gpt-4o-mini']
      }
    });
    expect(createBlocked.error).toBe(ModelErrEnum.teamModelNotSupport);
    expect(mocks.createChannel).not.toHaveBeenCalled();

    const enableBlocked = await Call(updateChannelStatusApi, {
      auth: owner,
      method: 'POST',
      body: { id: 1, status: 1, channelType: 'team' }
    });
    expect(enableBlocked.error).toBe(ModelErrEnum.teamModelNotSupport);

    // 团队模型草稿探活与已安装模型探活在 0 配额时必须被拒绝，且不得执行探活。
    const teamDraftTestBody = {
      channelType: 'team',
      channelId: 1,
      modelData: {
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'gpt-4o-mini',
        name: 'Team GPT-4o Mini',
        scope: ModelScopeEnum.team,
        isActive: true,
        config: { maxContext: 16000, maxResponse: 4000, quoteMaxToken: 8000 }
      }
    };
    const testBlocked = await Call(testModelApi, {
      auth: owner,
      method: 'POST',
      body: teamDraftTestBody
    });
    expect(testBlocked.error).toBe(ModelErrEnum.teamModelNotSupport);
    expect(mocks.testModelConnection).not.toHaveBeenCalled();

    // 降级后仍允许停用渠道与查看日志，便于清理旧资源。
    const disableAllowed = await Call(updateChannelStatusApi, {
      auth: owner,
      method: 'POST',
      body: { id: 1, status: 2, channelType: 'team' }
    });
    expect(disableAllowed.code).toBe(200);

    const logsAllowed = await Call(getChannelLogsApi, {
      auth: owner,
      method: 'GET',
      query: { ...logsQueryBase, channelType: 'team' }
    });
    expect(logsAllowed.code).toBe(200);

    // 套餐开启 teamModelRequestsPerMinute 后立即放行创建与模型探活。
    getTestInstanceConfig().commercial.subPlans = {
      standard: {
        free: { ...basePlan, teamModelRequestsPerMinute: 60 }
      }
    };
    const createAllowed = await Call(createChannelApi, {
      auth: owner,
      method: 'POST',
      body: {
        channelType: 'team',
        name: 'Team OpenAI',
        type: 1,
        key: 'sk-test',
        models: ['gpt-4o-mini']
      }
    });
    expect(createAllowed.code).toBe(200);
    expect(mocks.createChannel).toHaveBeenCalledTimes(1);

    const testAllowed = await Call(testModelApi, {
      auth: owner,
      method: 'POST',
      body: teamDraftTestBody
    });
    expect(testAllowed.code).toBe(200);
    expect(mocks.testModelConnection).toHaveBeenCalledTimes(1);
  });
});
