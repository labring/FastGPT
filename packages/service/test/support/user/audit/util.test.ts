import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import type { TeamAuditDTO, TeamAuditRepository } from '@fastgpt/dal/db/repos/teamAudit/repo.type';
import { CreateTeamAuditWriteSchema } from '@fastgpt/dal/db/repos/teamAudit/repo.type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { connectionLogMongo } from '@fastgpt/service/common/mongo';
import {
  clearTeamAuditCollection,
  findTeamAuditDocs,
  TEAM_AUDIT_COLLECTION_NAME,
  withTeamAuditRepoOverride
} from '@test/utils/teamAuditFixture';
import {
  AuditResourceSchema,
  AuditResourceTypeEnum,
  buildAppAuditResource,
  buildCollectionAuditResource,
  buildDatasetAuditResource,
  buildEntityAuditResource,
  buildSkillAuditResource,
  normalizeAuditListResources,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';

const auditRepoMocks = vi.hoisted(() => ({
  create: vi.fn<TeamAuditRepository['create']>(),
  insertMany: vi.fn<TeamAuditRepository['insertMany']>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createTeamAuditContainerMock } = await import('@test/utils/teamAuditFixture');
  return createTeamAuditContainerMock(actual, auditRepoMocks);
});

import { addAuditLog, addAuditLogs } from '@fastgpt/service/support/user/audit/util';

vi.unmock('@fastgpt/service/support/user/audit/util');

const input = {
  teamId: 'team-id',
  tmbId: 'member-id',
  event: AuditEventEnum.TRANSFER_TEAM_OWNERSHIP,
  params: { teamName: 'Team', oldOwnerName: 'Old owner', newOwnerName: 'New owner' }
};

const mockAuditDto: TeamAuditDTO = {
  _id: '68ad85a7463006c963799a06',
  teamId: '68ad85a7463006c963799a05',
  tmbId: '68ad85a7463006c963799a05',
  timestamp: new Date('2026-01-01T00:00:00.000Z'),
  event: AuditEventEnum.TRANSFER_TEAM_OWNERSHIP,
  metadata: {}
};

describe('addAuditLog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auditRepoMocks.create.mockResolvedValue(mockAuditDto);
    auditRepoMocks.insertMany.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes audit metadata', async () => {
    await expect(addAuditLog(input)).resolves.toBeUndefined();
    expect(auditRepoMocks.create).toHaveBeenCalledWith({
      data: {
        teamId: input.teamId,
        tmbId: input.tmbId,
        event: input.event,
        metadata: input.params
      }
    });
  });

  it('writes structured resources separately from display metadata', async () => {
    const resources = [
      buildAppAuditResource({
        _id: '68ad85a7463006c963799a05',
        name: 'My Tool',
        avatar: 'core/app/type/pluginFill',
        type: AppTypeEnum.workflowTool
      })
    ];

    await addAuditLog({ ...input, resources });

    expect(auditRepoMocks.create).toHaveBeenCalledWith({
      data: {
        teamId: input.teamId,
        tmbId: input.tmbId,
        event: input.event,
        resources,
        metadata: input.params
      }
    });
  });

  it('writes a system-scoped audit without a member ID', async () => {
    const params = { name: 'System', datasetName: 'Dataset', datasetType: 'dataset' };

    await expect(
      addAuditLog({
        teamId: input.teamId,
        scope: 'system',
        event: AuditEventEnum.CREATE_DATASET,
        params
      })
    ).resolves.toBeUndefined();

    expect(auditRepoMocks.create).toHaveBeenCalledWith({
      data: {
        teamId: input.teamId,
        scope: 'system',
        event: AuditEventEnum.CREATE_DATASET,
        metadata: params
      }
    });
  });

  it('retries temporary write failures', async () => {
    auditRepoMocks.create.mockRejectedValueOnce(new Error('temporary failure'));
    await expect(addAuditLog(input)).resolves.toBeUndefined();
    expect(auditRepoMocks.create).toHaveBeenCalledTimes(2);
  });

  it('handles exhausted retries internally', async () => {
    auditRepoMocks.create.mockRejectedValue(new Error('unavailable'));
    await expect(addAuditLog(input)).resolves.toBeUndefined();
    expect(auditRepoMocks.create).toHaveBeenCalledTimes(4);
  });

  it('does not retry non-retryable configuration or schema validation errors', async () => {
    auditRepoMocks.create.mockRejectedValueOnce(new DbConfigurationError('invalid log datasource'));
    await expect(addAuditLog(input)).resolves.toBeUndefined();
    expect(auditRepoMocks.create).toHaveBeenCalledTimes(1);
  });
});

describe('addAuditLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auditRepoMocks.create.mockResolvedValue(mockAuditDto);
    auditRepoMocks.insertMany.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves resource associations and accepts entries without resources in one batch', async () => {
    const resources = [
      buildDatasetAuditResource({
        _id: '68ad85a7463006c963799a05',
        name: 'Docs',
        type: DatasetTypeEnum.dataset
      }),
      buildCollectionAuditResource({
        _id: '68ad85a7463006c963799a06',
        datasetId: '68ad85a7463006c963799a05',
        name: 'guide.pdf',
        type: DatasetCollectionTypeEnum.file
      })
    ];

    await addAuditLogs([{ ...input, resources }, input]);

    expect(auditRepoMocks.insertMany).toHaveBeenCalledWith({
      items: [
        {
          teamId: input.teamId,
          tmbId: input.tmbId,
          event: input.event,
          resources,
          metadata: input.params
        },
        {
          teamId: input.teamId,
          tmbId: input.tmbId,
          event: input.event,
          metadata: input.params
        }
      ],
      tx: expect.objectContaining({
        dialect: 'mongo',
        datasource: 'log'
      })
    });
  });

  it('skips an empty batch', async () => {
    await expect(addAuditLogs([])).resolves.toBeUndefined();

    expect(auditRepoMocks.insertMany).not.toHaveBeenCalled();
  });

  it('absorbs DbTransactionOutcomeUnknownError internally without retrying so post-commit business mutations never fail', async () => {
    const outcomeUnknownError = new DbTransactionOutcomeUnknownError(
      new Error('UnknownTransactionCommitResult')
    );
    auditRepoMocks.insertMany.mockRejectedValueOnce(outcomeUnknownError);

    await expect(addAuditLogs([input])).resolves.toBeUndefined();

    expect(auditRepoMocks.insertMany).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-retryable configuration or schema validation errors', async () => {
    auditRepoMocks.insertMany.mockRejectedValueOnce(
      new DbConfigurationError('invalid log datasource')
    );

    await expect(addAuditLogs([input])).resolves.toBeUndefined();

    expect(auditRepoMocks.insertMany).toHaveBeenCalledTimes(1);
  });

  it('rolls back chunk 1 in the log transaction when chunk 2 fails before retrying 505 items', async () => {
    await clearTeamAuditCollection();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    await injectRepo(TeamAuditRepoToken).existsByTeamBefore({
      teamId,
      cutoffDate: new Date()
    });
    const auditModel = connectionLogMongo.models[TEAM_AUDIT_COLLECTION_NAME];
    expect(auditModel).toBeDefined();

    const originalInsertMany = auditModel.insertMany.bind(auditModel);
    const insertSpy = vi
      .spyOn(auditModel, 'insertMany')
      .mockImplementationOnce(originalInsertMany)
      .mockRejectedValueOnce(new Error('simulated chunk 2 transient failure'));

    const logs = Array.from({ length: 505 }, (_, seq) => ({
      teamId,
      tmbId,
      event: AuditEventEnum.LOGIN,
      params: { seq }
    }));

    try {
      await withTeamAuditRepoOverride({
        method: 'insertMany',
        override: (params, original) => original(params),
        run: () => addAuditLogs(logs)
      });

      expect(insertSpy).toHaveBeenCalledTimes(4);
      const persisted = await findTeamAuditDocs({ teamId });
      expect(persisted).toHaveLength(505);
      const seqs = persisted
        .map((doc) => Number(doc.metadata?.seq))
        .sort((left, right) => left - right);
      expect(seqs).toEqual(Array.from({ length: 505 }, (_, index) => index));
    } finally {
      insertSpy.mockRestore();
      await clearTeamAuditCollection();
    }
  });
});

describe('audit resource associations', () => {
  const objectId = '68ad85a7463006c963799a05';

  it('validates structured resources, supports builders, and normalizes legacy records', async () => {
    expectTypeOf<{
      type: AuditResourceTypeEnum;
      id?: string;
      name?: string;
    }>().toExtend<AuditResourceType>();

    const structured = [
      buildAppAuditResource({ _id: objectId, name: 'Bot', type: AppTypeEnum.simple }),
      buildAppAuditResource({ _id: objectId, name: 'Tool', type: AppTypeEnum.workflowTool }),
      buildAppAuditResource({ _id: objectId, name: 'Folder', type: AppTypeEnum.folder }),
      buildAppAuditResource({ _id: objectId, name: 'ToolFolder', type: AppTypeEnum.toolFolder }),
      buildDatasetAuditResource({ _id: objectId, name: 'KB', type: DatasetTypeEnum.dataset }),
      buildDatasetAuditResource({ _id: objectId, name: 'KBFolder', type: DatasetTypeEnum.folder }),
      buildCollectionAuditResource({
        _id: objectId,
        datasetId: objectId,
        name: 'spec.md',
        type: DatasetCollectionTypeEnum.file
      }),
      buildCollectionAuditResource({
        _id: objectId,
        datasetId: objectId,
        name: 'Dir',
        type: DatasetCollectionTypeEnum.folder
      }),
      buildSkillAuditResource({ _id: objectId, name: 'Skill', type: AgentSkillTypeEnum.skill }),
      buildSkillAuditResource({
        _id: objectId,
        name: 'SkillDir',
        type: AgentSkillTypeEnum.folder
      }),
      buildEntityAuditResource({
        type: AuditResourceTypeEnum.enterprise,
        name: 'Acme Corp'
      })!,
      buildEntityAuditResource({
        type: AuditResourceTypeEnum.apiKey,
        id: objectId,
        name: 'Prod Key',
        deleted: true
      })!
    ];

    const parsedAudit = CreateTeamAuditWriteSchema.safeParse({
      teamId: objectId,
      tmbId: objectId,
      event: AuditEventEnum.LOGIN,
      resources: structured
    });
    expect(parsedAudit.success).toBe(true);
    if (!parsedAudit.success) {
      throw new Error('Expected structured resources to parse');
    }
    expect(parsedAudit.data.resources?.[1].type).toBe(AuditResourceTypeEnum.tool);
    expect(parsedAudit.data.resources?.[2].type).toBe(AuditResourceTypeEnum.appFolder);
    expect(parsedAudit.data.resources?.[3].type).toBe(AuditResourceTypeEnum.toolFolder);
    expect(parsedAudit.data.resources?.[6]).toMatchObject({
      type: AuditResourceTypeEnum.collection,
      collectionType: DatasetCollectionTypeEnum.file
    });
    expect(parsedAudit.data.resources?.[7].type).toBe(AuditResourceTypeEnum.collectionFolder);
    expect(parsedAudit.data.resources?.[10]).toEqual({
      type: AuditResourceTypeEnum.enterprise,
      name: 'Acme Corp'
    });
    expect(parsedAudit.data.resources?.[11].deleted).toBe(true);

    expect(
      buildEntityAuditResource({ type: AuditResourceTypeEnum.member, name: '   ' })
    ).toBeUndefined();

    expect(
      normalizeAuditListResources([
        { appId: objectId },
        { appId: objectId, appType: AppTypeEnum.workflowTool },
        { datasetId: objectId },
        { skillId: objectId },
        {
          collectionId: objectId,
          datasetId: objectId,
          collectionType: DatasetCollectionTypeEnum.folder
        }
      ])
    ).toEqual([
      { type: AuditResourceTypeEnum.app, id: objectId },
      { type: AuditResourceTypeEnum.tool, id: objectId },
      { type: AuditResourceTypeEnum.dataset, id: objectId },
      { type: AuditResourceTypeEnum.skill, id: objectId },
      {
        type: AuditResourceTypeEnum.collectionFolder,
        id: objectId,
        datasetId: objectId,
        collectionType: DatasetCollectionTypeEnum.folder
      }
    ]);

    const legacyAudit = CreateTeamAuditWriteSchema.safeParse({
      teamId: objectId,
      tmbId: objectId,
      event: AuditEventEnum.LOGIN
    });
    expect(legacyAudit.success).toBe(true);
    if (!legacyAudit.success) {
      throw new Error('Expected legacy audit payload without resources to parse');
    }
    expect(legacyAudit.data.resources).toBeUndefined();
  });

  it.each([
    {},
    { type: 'unknown', id: objectId },
    { type: AuditResourceTypeEnum.app },
    { type: AuditResourceTypeEnum.app, name: '   ' },
    { type: AuditResourceTypeEnum.collection, id: objectId, datasetId: 'invalid-id' },
    { type: AuditResourceTypeEnum.collection, id: objectId, parentId: 'invalid-id' },
    { type: AuditResourceTypeEnum.collection, id: objectId, collectionType: 'invalid-type' },
    { type: AuditResourceTypeEnum.app, id: objectId, datasetId: objectId },
    { type: AuditResourceTypeEnum.dataset, id: objectId, parentId: objectId },
    {
      type: AuditResourceTypeEnum.app,
      id: objectId,
      collectionType: DatasetCollectionTypeEnum.file
    },
    { type: AuditResourceTypeEnum.app, id: objectId, unknownField: 'bad' },
    {
      type: AuditResourceTypeEnum.appFolder,
      id: objectId,
      name: 'Agents Dir',
      currentType: AuditResourceTypeEnum.toolFolder
    }
  ])('rejects an invalid resource item %j', (resource) => {
    expect(AuditResourceSchema.safeParse(resource).success).toBe(false);
    const parsed = CreateTeamAuditWriteSchema.safeParse({
      teamId: objectId,
      tmbId: objectId,
      event: AuditEventEnum.LOGIN,
      resources: [resource]
    });

    expect(parsed.success).toBe(false);
  });
});
