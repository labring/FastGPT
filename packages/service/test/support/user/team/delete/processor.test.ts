import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import type { AgentSkillRepository } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatFavouriteAppRepository } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo.type';
import type { ChatSettingRepository } from '@fastgpt/dal/db/repos/chatSetting/repo.type';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { DatasetCollectionTrainingOrchestrationOperations } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import type { McpKeyRepository } from '@fastgpt/dal/db/repos/mcpKey/repo.type';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import type { OpenApiRepository } from '@fastgpt/dal/db/repos/openApi/repo.type';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import type { TeamAuditRepository } from '@fastgpt/dal/db/repos/teamAudit/repo.type';
import type { TeamDiscountCouponRepository } from '@fastgpt/dal/db/repos/teamDiscountCoupon/repo.type';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import type { TeamSubscriptionRepository } from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import type { AgentSkillDeleteJobData } from '@fastgpt/dal/redis/bullmq';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { TmpDataEnum } from '@fastgpt/global/support/tmpData/constants';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { setMemberModelsCache } from '@fastgpt/service/support/permission/model/cache';
import { getTmpData } from '@fastgpt/service/support/tmpData/controller';
import { getMemberGroupId } from '@fastgpt/service/thirdProvider/aiproxy/group';

const mocks = vi.hoisted(() => ({
  withTeamLock: vi.fn(),
  existsTeamById: vi.fn<TeamRepository['existsById']>(),
  clearTeamSensitiveFieldsById: vi.fn<TeamRepository['clearSensitiveFieldsById']>(),
  deleteTeamById: vi.fn<TeamRepository['deleteById']>(),
  deleteDatasets: vi.fn(),
  deleteApps: vi.fn(),
  deleteSkills: vi.fn(),
  deleteEvaluations: vi.fn(),
  deleteTeamImages: vi.fn(),
  deleteMany: vi.fn(),
  deleteChatSettingByTeam: vi.fn<ChatSettingRepository['deleteByTeam']>(),
  deleteChatFavouriteAppByTeam: vi.fn<ChatFavouriteAppRepository['deleteByTeam']>(),
  deleteOpenApiByTeam: vi.fn<OpenApiRepository['deleteByTeam']>(),
  deleteOutLinkByTeam: vi.fn<OutLinkRepository['deleteByTeam']>(),
  deleteMcpByTeam: vi.fn<McpKeyRepository['deleteByTeam']>(),
  deleteTeamAuditByTeam: vi.fn<TeamAuditRepository['deleteByTeam']>(),
  deleteTeamDiscountCouponByTeam: vi.fn<TeamDiscountCouponRepository['deleteByTeam']>(),
  hasPending: vi.fn<() => Promise<boolean>>(),
  deleteTeamSubscriptionByTeam: vi.fn<TeamSubscriptionRepository['deleteByTeam']>(),
  deleteTrainingPauseByTeam:
    vi.fn<DatasetCollectionTrainingOrchestrationOperations['deleteTrainingPauseByTeam']>(),
  findTrainingPauseState:
    vi.fn<DatasetCollectionTrainingOrchestrationOperations['findTeamTrainingPauseState']>(),
  canRunOceanBasePauseRecovery: false,
  finalTxDialect: 'mongo' as 'mongo' | 'oceanbase',
  countApps: vi.fn<AppRepository['count']>(),
  countDatasets: vi.fn<DatasetRepository['count']>(),
  countSkills: vi.fn<AgentSkillRepository['countByTeam']>(),
  addSkillDeleteJob: vi.fn<(data: AgentSkillDeleteJobData) => Promise<void>>(),
  markDeletedSkillsByTeam: undefined as AgentSkillRepository['markDeletedByTeam'] | undefined,
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: mocks.withTeamLock
}));

vi.mock('@fastgpt/service/core/dataset/delete/processor', () => ({
  deleteTeamAllDatasets: mocks.deleteDatasets
}));

vi.mock('@fastgpt/service/core/ai/skill/delete/processor', () => ({
  deleteTeamAllSkills: mocks.deleteSkills
}));

vi.mock('@fastgpt/service/core/ai/skill/delete/index', () => ({
  addAgentSkillDeleteJob: mocks.addSkillDeleteJob
}));

vi.mock('@fastgpt/service/support/user/team/delete/utils', () => ({
  onDelAllApp: mocks.deleteApps
}));

vi.mock('@fastgpt/service/core/app/evaluation/delete', () => ({
  deleteEvaluationsByTeamId: mocks.deleteEvaluations
}));

vi.mock('@fastgpt/service/common/file/image/service', () => ({
  imageService: { deleteImagesByTeam: mocks.deleteTeamImages }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token.name === 'AppRepository') {
        return { count: mocks.countApps };
      }
      if (token.name === 'TeamRepository') {
        const actualTeamRepo = actual.injectRepo(token);
        return {
          ...actualTeamRepo,
          existsById: mocks.existsTeamById,
          clearSensitiveFieldsById: mocks.clearTeamSensitiveFieldsById,
          deleteById: mocks.deleteTeamById
        };
      }
      if (token.name === 'ChatSettingRepository') {
        return { deleteByTeam: mocks.deleteChatSettingByTeam };
      }
      if (token.name === 'ChatFavouriteAppRepository') {
        return { deleteByTeam: mocks.deleteChatFavouriteAppByTeam };
      }
      if (token.name === 'DatasetRepository') {
        return { count: mocks.countDatasets };
      }
      if (token.name === 'AgentSkillRepository') {
        const actualSkillRepo = actual.injectRepo(token);
        return new Proxy(actualSkillRepo, {
          get(target, prop, receiver) {
            if (prop === 'countByTeam') return mocks.countSkills;
            if (prop === 'markDeletedByTeam' && mocks.markDeletedSkillsByTeam) {
              return mocks.markDeletedSkillsByTeam;
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }
      if (token.name === 'OpenApiRepository') {
        return { deleteByTeam: mocks.deleteOpenApiByTeam };
      }
      if (token.name === 'OutLinkRepository') {
        return { deleteByTeam: mocks.deleteOutLinkByTeam };
      }
      if (token.name === 'McpKeyRepository') {
        return { deleteByTeam: mocks.deleteMcpByTeam };
      }
      if (token.name === 'TeamAuditRepository') {
        return { deleteByTeam: mocks.deleteTeamAuditByTeam };
      }
      if (token.name === 'TeamDiscountCouponRepository') {
        return { deleteByTeam: mocks.deleteTeamDiscountCouponByTeam };
      }
      if (token.name === 'UsageTaskRepository') return { hasPending: mocks.hasPending };
      if (token.name === 'DatasetCollectionTrainingOrchestrationRepository') {
        return {
          bounded: mocks.canRunOceanBasePauseRecovery
            ? {
                deleteTrainingPauseByTeam: mocks.deleteTrainingPauseByTeam,
                findTeamTrainingPauseState: mocks.findTrainingPauseState
              }
            : undefined
        };
      }
      if (token.name === 'TeamSubscriptionRepository') {
        return { deleteByTeam: mocks.deleteTeamSubscriptionByTeam };
      }
      return actual.injectRepo(token);
    }
  };
});

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    resolveTransactionDialect: (repos: Parameters<typeof actual.resolveTransactionDialect>[0]) =>
      mocks.finalTxDialect === 'oceanbase' && repos.length > 0
        ? 'oceanbase'
        : actual.resolveTransactionDialect(repos)
  };
});

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      info: mocks.loggerInfo,
      warn: mocks.loggerWarn,
      error: mocks.loggerError
    })
  };
});

import { teamDeleteProcessor } from '@fastgpt/service/support/user/team/delete/processor';

const createJob = (attemptsMade: number) =>
  ({
    data: { teamId: 'team-1' },
    attemptsMade,
    opts: { attempts: 10 }
  }) as Parameters<typeof teamDeleteProcessor>[0];

describe('teamDeleteProcessor failure logging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withTeamLock.mockImplementation(async (_teamId, callback) => callback());
    mocks.existsTeamById.mockResolvedValue(true);
    mocks.clearTeamSensitiveFieldsById.mockResolvedValue(true);
    mocks.deleteTeamById.mockResolvedValue(true);
    mocks.deleteDatasets.mockResolvedValue(undefined);
    mocks.deleteApps.mockResolvedValue(undefined);
    mocks.deleteSkills.mockResolvedValue(undefined);
    mocks.deleteEvaluations.mockResolvedValue(undefined);
    mocks.deleteTeamImages.mockResolvedValue(0);
    mocks.deleteMany.mockResolvedValue(undefined);
    mocks.deleteChatSettingByTeam.mockResolvedValue(0);
    mocks.deleteChatFavouriteAppByTeam.mockResolvedValue(0);
    mocks.deleteOpenApiByTeam.mockResolvedValue(0);
    mocks.deleteOutLinkByTeam.mockResolvedValue(0);
    mocks.deleteMcpByTeam.mockResolvedValue(0);
    mocks.deleteTeamAuditByTeam.mockResolvedValue(0);
    mocks.deleteTeamDiscountCouponByTeam.mockResolvedValue(0);
    mocks.hasPending.mockResolvedValue(false);
    mocks.deleteTeamSubscriptionByTeam.mockResolvedValue(0);
    mocks.deleteTrainingPauseByTeam.mockResolvedValue(0);
    mocks.findTrainingPauseState.mockResolvedValue(undefined);
    mocks.countApps.mockResolvedValue(1);
    mocks.countDatasets.mockResolvedValue(0);
    mocks.countSkills.mockResolvedValue(0);
    mocks.markDeletedSkillsByTeam = undefined;
    mocks.addSkillDeleteJob.mockReset().mockResolvedValue(undefined);
  });

  it('retains the subscription while team usage is pending', async () => {
    mocks.countApps.mockResolvedValueOnce(0);
    mocks.hasPending.mockResolvedValueOnce(true);
    const job = createJob(0);
    job.data.teamId = new Types.ObjectId().toHexString();
    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      'Team resources are still being deleted'
    );
    expect(mocks.deleteTeamSubscriptionByTeam).not.toHaveBeenCalled();
  });

  it('silently retries expected resource deletion lag before the final attempt', async () => {
    const job = createJob(0);

    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      'Team resources are still being deleted'
    );

    expect(mocks.deleteTeamImages).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteChatSettingByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteChatFavouriteAppByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteOpenApiByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteOutLinkByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteMcpByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteTeamAuditByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteTeamDiscountCouponByTeam).toHaveBeenCalledWith({ teamId: 'team-1' });
    expect(mocks.deleteTeamSubscriptionByTeam).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith('Team delete started', { teamId: 'team-1' });
    expect(mocks.loggerWarn).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('does not repeat the start log during retries', async () => {
    const job = createJob(1);

    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      'Team resources are still being deleted'
    );

    expect(mocks.loggerInfo).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('logs expected resource deletion lag as an error on the final attempt', async () => {
    const job = createJob(9);

    mocks.countApps.mockResolvedValueOnce(5);

    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      'Team resources are still being deleted'
    );

    expect(mocks.loggerInfo).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith('Team delete failed after retries', {
      teamId: 'team-1',
      attempts: 10,
      remainingApps: 5,
      remainingDatasets: 0,
      remainingSkills: 0
    });
  });

  it('invokes deleteTeamAllSkills and defers team deletion while agent skills remain', async () => {
    const job = createJob(9);

    mocks.countApps.mockResolvedValueOnce(0);
    mocks.countDatasets.mockResolvedValueOnce(0);
    mocks.countSkills.mockResolvedValueOnce(2);

    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      'Team resources are still being deleted'
    );

    expect(mocks.deleteSkills).toHaveBeenCalledWith('team-1');
    expect(mocks.deleteTeamSubscriptionByTeam).not.toHaveBeenCalled();
    expect(mocks.deleteTeamById).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith('Team delete failed after retries', {
      teamId: 'team-1',
      attempts: 10,
      remainingApps: 0,
      remainingDatasets: 0,
      remainingSkills: 2
    });
  });

  it('logs infrastructure failures as errors without waiting for retries to exhaust', async () => {
    const error = new Error('mongo unavailable');
    mocks.existsTeamById.mockRejectedValueOnce(error);
    const job = createJob(0);

    await expect(teamDeleteProcessor(job)).rejects.toThrow('mongo unavailable');

    expect(mocks.loggerWarn).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledWith('Team delete failed', {
      teamId: 'team-1',
      error
    });
  });

  it('cleans up group member relations for legacy default and normal groups with corrupted updateTime', async () => {
    const teamObjectId = new Types.ObjectId();
    const teamId = teamObjectId.toHexString();
    const corruptedDefaultGroupId = new Types.ObjectId();
    const corruptedNormalGroupId = new Types.ObjectId();
    const memberA = new Types.ObjectId().toHexString();
    const memberB = new Types.ObjectId().toHexString();

    await connectionMongo.connection.collection('team_member_groups').insertMany([
      {
        _id: corruptedDefaultGroupId,
        teamId: teamObjectId,
        name: DefaultGroupName,
        avatar: '/imgs/default.png',
        updateTime: 'not-a-date'
      },
      {
        _id: corruptedNormalGroupId,
        teamId: teamObjectId,
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png',
        updateTime: 'not-a-date'
      }
    ]);
    await injectRepo(GroupMemberRepoToken).create({
      data: {
        groupId: corruptedDefaultGroupId.toHexString(),
        tmbId: memberA,
        role: GroupMemberRole.member
      }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: {
        groupId: corruptedNormalGroupId.toHexString(),
        tmbId: memberB,
        role: GroupMemberRole.owner
      }
    });
    const org = await injectRepo(OrgRepoToken).create({
      data: {
        teamId,
        pathId: 'cleanup-root',
        path: '',
        name: 'ROOT'
      }
    });
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [{ teamId, orgId: org._id, tmbId: memberA }]
    });

    mocks.existsTeamById.mockResolvedValueOnce(true);
    mocks.countApps.mockResolvedValueOnce(0);
    mocks.countDatasets.mockResolvedValueOnce(0);

    await teamDeleteProcessor({
      data: { teamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);

    expect(await injectRepo(MemberGroupRepoToken).listIdsByTeam({ teamId })).toEqual([]);
    expect(
      await injectRepo(GroupMemberRepoToken).listByGroupIds({
        groupIds: [corruptedDefaultGroupId.toHexString(), corruptedNormalGroupId.toHexString()]
      })
    ).toEqual([]);
    expect(await injectRepo(OrgRepoToken).listPathIdsByTeam({ teamId })).toEqual([]);
    expect(await injectRepo(OrgMemberRepoToken).listByTeam({ teamId })).toEqual([]);
  });

  it('proceeds with deletion cleanup via real TeamRepoToken.existsById when team doc has dirty balance string and deleteTime', async () => {
    const teamObjectId = new Types.ObjectId();
    const teamId = teamObjectId.toHexString();
    await connectionMongo.connection.collection('teams').insertOne({
      _id: teamObjectId,
      name: 'Legacy Corrupted Balance Team',
      balance: '1200',
      deleteTime: new Date('2026-04-01T00:00:00.000Z')
    });
    onTestFinished(async () => {
      await connectionMongo.connection.collection('teams').deleteOne({ _id: teamObjectId });
    });

    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const realTeamRepo = actualContainer.injectRepo(TeamRepoToken);

    // 对照基线：完整 TeamReadSchema 会因脏字段 balance='1200' 抛 DbRecordCorruptedError
    await expect(realTeamRepo.findById({ id: teamId })).rejects.toThrow(DbRecordCorruptedError);

    mocks.existsTeamById.mockImplementationOnce((params) => realTeamRepo.existsById(params));
    mocks.clearTeamSensitiveFieldsById.mockImplementationOnce((params) =>
      realTeamRepo.clearSensitiveFieldsById(params)
    );
    mocks.deleteTeamById.mockImplementationOnce((params) => realTeamRepo.deleteById(params));
    mocks.countApps.mockResolvedValueOnce(0);
    mocks.countDatasets.mockResolvedValueOnce(0);

    await teamDeleteProcessor({
      data: { teamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);

    expect(mocks.existsTeamById).toHaveBeenCalledWith({ id: teamId });
    expect(mocks.deleteTeamImages).toHaveBeenCalledWith({ teamId });
    expect(mocks.clearTeamSensitiveFieldsById).toHaveBeenCalledWith({ id: teamId });
    const tx = mocks.deleteTeamById.mock.calls[0][0].tx;
    expect(tx).toBeDefined();
    expect(mocks.hasPending).toHaveBeenCalledWith(teamId, tx);
    expect(mocks.deleteTeamSubscriptionByTeam).toHaveBeenCalledWith({ teamId, tx });
    expect(mocks.deleteTeamById).toHaveBeenCalledWith({ id: teamId, tx });
    expect(
      await connectionMongo.connection.collection('teams').findOne({ _id: teamObjectId })
    ).toBeNull();
  });

  it('skips OceanBase training pause cleanup in Mongo mode and cleans/verifies in OceanBase mode', async () => {
    const teamId = new Types.ObjectId().toHexString();
    mocks.countApps.mockResolvedValue(0);
    mocks.countDatasets.mockResolvedValue(0);
    mocks.countSkills.mockResolvedValue(0);

    mocks.canRunOceanBasePauseRecovery = false;
    mocks.finalTxDialect = 'mongo';
    await teamDeleteProcessor({
      data: { teamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);
    expect(mocks.deleteTrainingPauseByTeam).not.toHaveBeenCalled();
    expect(mocks.findTrainingPauseState).not.toHaveBeenCalled();

    mocks.canRunOceanBasePauseRecovery = true;
    mocks.finalTxDialect = 'oceanbase';
    mocks.deleteTrainingPauseByTeam.mockResolvedValueOnce(1);
    mocks.findTrainingPauseState.mockResolvedValueOnce(undefined);
    onTestFinished(() => {
      mocks.canRunOceanBasePauseRecovery = false;
      mocks.finalTxDialect = 'mongo';
    });

    await teamDeleteProcessor({
      data: { teamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);
    expect(mocks.deleteTrainingPauseByTeam).toHaveBeenCalledWith(
      expect.objectContaining({ teamId })
    );
    expect(mocks.findTrainingPauseState).toHaveBeenCalledWith(expect.objectContaining({ teamId }));
  });

  it('aborts final team deletion and keeps retry path when OceanBase training pause cleanup fails or leaves state', async () => {
    mocks.canRunOceanBasePauseRecovery = true;
    mocks.finalTxDialect = 'oceanbase';
    onTestFinished(() => {
      mocks.canRunOceanBasePauseRecovery = false;
      mocks.finalTxDialect = 'mongo';
    });

    const error = new Error('pause cleanup failed');
    mocks.countApps.mockResolvedValue(0);
    mocks.countDatasets.mockResolvedValue(0);
    mocks.countSkills.mockResolvedValue(0);
    mocks.deleteTrainingPauseByTeam.mockRejectedValueOnce(error);
    const job = createJob(0);
    job.data.teamId = new Types.ObjectId().toHexString();

    await expect(teamDeleteProcessor(job)).rejects.toThrow(error);
    expect(mocks.deleteTeamById).not.toHaveBeenCalled();

    mocks.deleteTrainingPauseByTeam.mockResolvedValueOnce(0);
    mocks.findTrainingPauseState.mockResolvedValueOnce({ version: 1, gateVersion: 0 });
    await expect(teamDeleteProcessor(job)).rejects.toThrow(
      `Failed to clean dataset training pause state for team ${job.data.teamId}`
    );
    expect(mocks.deleteTeamById).not.toHaveBeenCalled();
  });

  it('deleteTeamAllSkills soft-deletes team skills in bounded batches and only enqueues roots after commit', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const otherTeamId = new Types.ObjectId().toHexString();
    const deletedParentId = new Types.ObjectId().toHexString();

    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const actualSkillDeleteProcessor = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/skill/delete/processor')
    >('@fastgpt/service/core/ai/skill/delete/processor');

    const skillRepo = actualContainer.injectRepo(AgentSkillRepoToken);
    const rootFolder = await skillRepo.create({
      data: {
        teamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: null,
        type: AgentSkillTypeEnum.folder,
        source: AgentSkillSourceEnum.personal,
        name: 'Root Folder'
      }
    });
    const childSkill = await skillRepo.create({
      data: {
        teamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: rootFolder._id,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        name: 'Child Skill'
      }
    });
    const preDeletedRoot = await skillRepo.create({
      data: {
        teamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: null,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        name: 'Pre Deleted Root'
      }
    });
    await skillRepo.markDeletedByIds({ ids: [preDeletedRoot._id], teamId });
    const orphanSkill = await skillRepo.create({
      data: {
        teamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: deletedParentId,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        name: 'Orphan Skill'
      }
    });
    const otherTeamSkill = await skillRepo.create({
      data: {
        teamId: otherTeamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: null,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        name: 'Other Team Skill'
      }
    });

    const allTeamSkillIds = [rootFolder._id, childSkill._id, preDeletedRoot._id, orphanSkill._id];
    const enqueueObservations: Array<{
      data: AgentSkillDeleteJobData;
      committedDeletedCount: number;
    }> = [];
    mocks.addSkillDeleteJob.mockImplementation(async (data) => {
      // 在投递发生瞬间从事务外读取，验证只有事务提交完成后才入队。
      const visibleDeletedIds = await skillRepo.findDeletedIdsByIds({
        ids: allTeamSkillIds,
        teamId
      });
      enqueueObservations.push({
        data,
        committedDeletedCount: visibleDeletedIds.length
      });
    });

    await actualSkillDeleteProcessor.deleteTeamAllSkills(teamId);

    const [deletedIds, otherTeamCount] = await Promise.all([
      skillRepo.findDeletedIdsByIds({
        ids: allTeamSkillIds,
        teamId
      }),
      skillRepo.countByTeam({ teamId: otherTeamId })
    ]);
    expect(deletedIds.sort()).toEqual([...allTeamSkillIds].sort());
    expect(otherTeamCount).toBe(1);
    expect(
      await skillRepo.findDeletedIdsByIds({ ids: [otherTeamSkill._id], teamId: otherTeamId })
    ).toEqual([]);

    expect(enqueueObservations).toHaveLength(3);
    expect(enqueueObservations.every((item) => item.committedDeletedCount === 4)).toBe(true);
    expect(enqueueObservations.map((item) => item.data.skillId).sort()).toEqual(
      [rootFolder._id, preDeletedRoot._id, orphanSkill._id].sort()
    );
    expect(enqueueObservations.every((item) => item.data.teamId === teamId)).toBe(true);
  });

  it('deleteTeamAllSkills rolls back soft-deletes and enqueues zero jobs when transaction aborts', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const actualSkillDeleteProcessor = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/skill/delete/processor')
    >('@fastgpt/service/core/ai/skill/delete/processor');

    const skillRepo = actualContainer.injectRepo(AgentSkillRepoToken);
    const activeSkill = await skillRepo.create({
      data: {
        teamId,
        tmbId: new Types.ObjectId().toHexString(),
        parentId: null,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        name: 'Rollback Skill'
      }
    });

    mocks.markDeletedSkillsByTeam = async (params) => {
      await skillRepo.markDeletedByTeam(params);
      throw new Error('mark deleted failed before commit');
    };

    try {
      await expect(actualSkillDeleteProcessor.deleteTeamAllSkills(teamId)).rejects.toThrow(
        'mark deleted failed before commit'
      );
    } finally {
      mocks.markDeletedSkillsByTeam = undefined;
    }

    expect(mocks.addSkillDeleteJob).not.toHaveBeenCalled();
    expect(await skillRepo.findDeletedIdsByIds({ ids: [activeSkill._id], teamId })).toEqual([]);
    expect(await skillRepo.findActiveIdsByIds({ ids: [activeSkill._id], teamId })).toEqual([
      activeSkill._id
    ]);
  });

  it('deleteTeamAllSkills continues enqueueing remaining roots when one job fails and retries failed root on next run', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const actualSkillDeleteProcessor = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/skill/delete/processor')
    >('@fastgpt/service/core/ai/skill/delete/processor');

    const skillRepo = actualContainer.injectRepo(AgentSkillRepoToken);
    const createRoot = (name: string) =>
      skillRepo.create({
        data: {
          teamId,
          tmbId: new Types.ObjectId().toHexString(),
          parentId: null,
          type: AgentSkillTypeEnum.skill,
          source: AgentSkillSourceEnum.personal,
          name
        }
      });
    const [rootA, rootB, rootC] = await Promise.all([
      createRoot('Root A'),
      createRoot('Root B'),
      createRoot('Root C')
    ]);
    const allRootIds = [rootA._id, rootB._id, rootC._id];

    const enqueueError = new Error('jobId unknown');
    let failedSkillId: string | undefined;
    const firstAttemptIds: string[] = [];
    mocks.addSkillDeleteJob.mockImplementation(async (data) => {
      firstAttemptIds.push(data.skillId);
      if (failedSkillId === undefined) {
        failedSkillId = data.skillId;
        throw enqueueError;
      }
      await skillRepo.deleteByIds({ ids: [data.skillId], teamId });
    });

    await expect(actualSkillDeleteProcessor.deleteTeamAllSkills(teamId)).resolves.toBeUndefined();

    expect(failedSkillId).toBeDefined();
    expect(firstAttemptIds).toHaveLength(3);
    expect([...firstAttemptIds].sort()).toEqual([...allRootIds].sort());
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'Failed to enqueue agent skill delete job for team deletion',
      {
        teamId,
        skillId: failedSkillId,
        error: enqueueError
      }
    );
    expect(await skillRepo.findDeletedIdsByIds({ ids: allRootIds, teamId })).toEqual([
      failedSkillId
    ]);

    const secondAttemptIds: string[] = [];
    mocks.addSkillDeleteJob.mockImplementation(async (data) => {
      secondAttemptIds.push(data.skillId);
      await skillRepo.deleteByIds({ ids: [data.skillId], teamId });
    });

    await expect(actualSkillDeleteProcessor.deleteTeamAllSkills(teamId)).resolves.toBeUndefined();

    expect(secondAttemptIds).toEqual([failedSkillId]);
    expect(await skillRepo.countByTeam({ teamId })).toBe(0);
    expect(await skillRepo.findDeletedIdsByIds({ ids: allRootIds, teamId })).toEqual([]);
  });

  it('clears deleted team MemberModels cache without affecting other teams', async () => {
    const deletedTeamId = new Types.ObjectId().toHexString();
    const deletedTmbId = new Types.ObjectId().toHexString();
    const otherTeamId = new Types.ObjectId().toHexString();
    const otherTmbId = new Types.ObjectId().toHexString();

    await setMemberModelsCache({
      teamId: deletedTeamId,
      tmbId: deletedTmbId,
      modelIds: ['gpt-4o'],
      catalogVersion: '1:0',
      hasManagePer: false
    });
    await setMemberModelsCache({
      teamId: otherTeamId,
      tmbId: otherTmbId,
      modelIds: ['gpt-4o'],
      catalogVersion: '1:1',
      hasManagePer: false
    });

    mocks.existsTeamById.mockResolvedValueOnce(true);
    mocks.countApps.mockResolvedValueOnce(0);
    mocks.countDatasets.mockResolvedValueOnce(0);
    mocks.hasPending.mockResolvedValueOnce(false);

    await teamDeleteProcessor({
      data: { teamId: deletedTeamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);

    expect(
      await getTmpData({
        type: TmpDataEnum.MemberModels,
        metadata: { teamId: deletedTeamId, tmbId: deletedTmbId }
      })
    ).toBeNull();
    expect(
      await getTmpData({
        type: TmpDataEnum.MemberModels,
        metadata: { teamId: otherTeamId, tmbId: otherTmbId }
      })
    ).not.toBeNull();
  });

  it('soft-deletes team models and persists all member AI Proxy cleanup groupIds to outbox before deleting team members', async () => {
    const deletedTeamId = new Types.ObjectId().toHexString();
    const otherTeamId = new Types.ObjectId().toHexString();
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const aiModelRepo = injectRepo(AIModelRepoToken);
    const catalogRepo = injectRepo(AIModelCatalogRepoToken);
    const probeRepo = injectRepo(ModelStatusProbeRecordRepoToken);

    const [memberA, memberB, otherMember] = await Promise.all([
      teamMemberRepo.create({
        data: {
          teamId: deletedTeamId,
          userId: new Types.ObjectId().toHexString(),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        }
      }),
      teamMemberRepo.create({
        data: {
          teamId: deletedTeamId,
          userId: new Types.ObjectId().toHexString(),
          status: TeamMemberStatusEnum.leave
        }
      }),
      teamMemberRepo.create({
        data: {
          teamId: otherTeamId,
          userId: new Types.ObjectId().toHexString(),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        }
      })
    ]);

    const [deletedTeamModel, otherTeamModel] = await Promise.all([
      aiModelRepo.create({
        data: {
          model: `deleted-team-model-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Deleted Team Model',
          scope: ModelScopeEnum.team,
          teamId: deletedTeamId,
          tmbId: memberA._id
        }
      }),
      aiModelRepo.create({
        data: {
          model: `other-team-model-${Date.now()}`,
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Other Team Model',
          scope: ModelScopeEnum.team,
          teamId: otherTeamId,
          tmbId: otherMember._id
        }
      })
    ]);
    const now = new Date();
    await probeRepo.create({
      data: {
        modelId: deletedTeamModel._id,
        name: deletedTeamModel.name,
        model: deletedTeamModel.model,
        provider: deletedTeamModel.provider,
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.green,
        latencyMs: 60,
        attempts: 1,
        startedAt: now,
        requestStartedAt: now,
        requestEndedAt: now
      }
    });

    mocks.existsTeamById.mockResolvedValueOnce(true);
    mocks.countApps.mockResolvedValueOnce(0);
    mocks.countDatasets.mockResolvedValueOnce(0);
    mocks.countSkills.mockResolvedValueOnce(0);
    mocks.hasPending.mockResolvedValueOnce(false);

    await teamDeleteProcessor({
      data: { teamId: deletedTeamId },
      attemptsMade: 0,
      opts: { attempts: 10 }
    } as Parameters<typeof teamDeleteProcessor>[0]);

    // 成员表已清空，但待清理分组已在删除成员前持久化进 outbox
    expect(await teamMemberRepo.listIdsByTeam({ teamId: deletedTeamId })).toEqual([]);
    expect(
      await aiModelRepo.listSortOrdersInScope({
        scope: { scope: ModelScopeEnum.team, teamId: deletedTeamId }
      })
    ).toEqual([]);
    expect(
      await probeRepo.findLatestStatusByModelId({
        modelId: deletedTeamModel._id,
        minRequestEndedAt: new Date(now.getTime() - 60_000)
      })
    ).toBeNull();
    expect(
      (
        await catalogRepo.listPendingChannelCleanups!({
          scope: ModelScopeEnum.team,
          teamId: deletedTeamId
        })
      ).sort()
    ).toEqual([getMemberGroupId(memberA._id), getMemberGroupId(memberB._id)].sort());

    // 其他团队模型与 outbox 完全隔离
    expect(
      await aiModelRepo.findByIdInScope({
        modelId: otherTeamModel._id,
        scope: { scope: ModelScopeEnum.team, teamId: otherTeamId }
      })
    ).not.toBeNull();
    expect(
      await catalogRepo.listPendingChannelCleanups!({
        scope: ModelScopeEnum.team,
        teamId: otherTeamId
      })
    ).toEqual([]);
  });
});
