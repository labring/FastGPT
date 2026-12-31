import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import { findDatasetRawDoc } from '@test/utils/datasetModelIssueFixture';
import { getTestInstanceConfig, setTestLicenseActive } from '@test/utils/instanceConfigSnapshot';

import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import {
  ExternalDatasetSecretMaskedValue,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import updateHandler from '@/pages/api/core/dataset/update';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import type { UpdateDatasetBody } from '@fastgpt/global/openapi/core/dataset/api';
import { RebuildEmbeddingBodySchema } from '@fastgpt/global/openapi/core/dataset/training/api';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  AuthUserTypeEnum,
  ManageRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { processTeamMemberLeaveHandoverTask } from '@fastgpt/service/support/user/team/leaveHandover/processor';
import type { CreateDatasetCollectionWriteInput } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY
} from '@fastgpt/service/core/dataset/apiDataset/utils';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { datasetResourceTreePermissionAdapter } from '@fastgpt/service/core/dataset/service';
import { getLegacyDatasetTrainingCollection } from '@test/utils/legacyDatasetTrainingFixture';
import * as permissionSwitch from '@fastgpt/service/support/permission/collection/enable';
import {
  disableDatasetCollectionPermissions,
  enableDatasetCollectionPermissions
} from '@fastgpt/service/support/permission/collection/enable';
import {
  createResourceDefaultCollaborators,
  getResourceOwnedClbs
} from '@fastgpt/service/support/permission/controller';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { getFakeUsers, getRootUser, getUser } from '@test/datas/users';
import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const createCollectionDoc = async (
  item: Omit<CreateDatasetCollectionWriteInput, 'nameSortKey'>
) => {
  const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [{ ...item, nameSortKey: buildDatasetCollectionNameSortKey(item.name) }]
  });
  return created;
};

const { enqueueDatasetPermissionSync } = vi.hoisted(() => ({
  enqueueDatasetPermissionSync: vi.fn()
}));

const { beforeUpdateTransaction } = vi.hoisted(() => ({
  beforeUpdateTransaction: { current: null as null | (() => Promise<void>) }
}));

// 在 authDataset 之后、handler 事务开始之前插入一次外部写入，复现并发请求的提交时序。
vi.mock('@fastgpt/service/support/permission/model/auth', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/support/permission/model/auth')>();
  return {
    ...actual,
    assertAuthModels: async (props: Parameters<typeof actual.assertAuthModels>[0]) => {
      const hook = beforeUpdateTransaction.current;
      beforeUpdateTransaction.current = null;
      if (hook) await hook();
      return actual.assertAuthModels(props);
    }
  };
});

const { getExternalDatasetPluginDetail } = vi.hoisted(() => ({
  getExternalDatasetPluginDetail: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset')
    >();
  return { ...actual, getExternalDatasetPluginDetail };
});

vi.mock('@fastgpt/service/core/dataset/datasetPermissionSync', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/dataset/datasetPermissionSync')>();
  return { ...actual, enqueueDatasetPermissionSync };
});

/** Snapshot ACL rows in a stable order so assertions compare exact permission sets. */
const toPermissionRows = (collaborators: { tmbId?: unknown; permission: number }[]) =>
  collaborators
    .map((collaborator) => ({
      tmbId: String(collaborator.tmbId),
      permission: collaborator.permission
    }))
    .sort((a, b) => a.tmbId.localeCompare(b.tmbId));

/** Materialize the owner snapshot of a freshly created dataset, same as the production create flow. */
const createDatasetWithOwnerSnapshot = async ({
  teamId,
  tmbId,
  name,
  type,
  externalDatasetConfig
}: {
  teamId: string;
  tmbId: string;
  name: string;
  type: DatasetTypeEnum;
  externalDatasetConfig?: ExternalDatasetConfigType;
}) => {
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      teamId: String(teamId),
      tmbId: String(tmbId),
      name,
      type,
      ...(externalDatasetConfig && { externalDatasetConfig })
    }
  });
  await runInTransaction((tx) =>
    createResourceDefaultCollaborators({
      resource: {
        _id: String(dataset._id),
        type: dataset.type,
        teamId: String(dataset.teamId)
      },
      resourceType: PerResourceTypeEnum.dataset,
      tmbId: String(dataset.tmbId),
      tx
    })
  );
  return dataset;
};

/** Replace a dataset ACL snapshot with the given full collaborator list. */
const setDatasetCollaborators = async ({
  datasetId,
  teamId,
  type,
  collaborators
}: {
  datasetId: string;
  teamId: string;
  type: string;
  collaborators: { tmbId: string; permission: number }[];
}) => {
  await runInTransaction(async (tx) => {
    await resourcePermissionService.updateResourceCollaborators({
      resource: { _id: datasetId, type, teamId },
      resourceTreeAdapter: datasetResourceTreePermissionAdapter,
      resourceType: PerResourceTypeEnum.dataset,
      oldCollaborators: await getResourceOwnedClbs({
        teamId,
        resourceId: datasetId,
        resourceType: PerResourceTypeEnum.dataset,
        tx
      }),
      newCollaborators: collaborators,
      tx
    });
  });
};

describe('update dataset', () => {
  it('recomputes issues for all model slots from the locked dataset', async () => {
    const owner = await getUser('update-dataset-model-issue');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'dataset-model-issue',
        agentModelId: 'old-agent-model',
        vectorModelId: 'old-vector-model',
        modelIssues: [{ modelId: 'old-agent-model', slot: 'agent', status: 'invalid' }]
      }
    });
    const result = await Call(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), agentModelId: getModelTestDefaults().llm!.modelId }
    });
    expect(result.code).toBe(200);
    expect((await findDatasetRawDoc(dataset._id))?.modelIssues).toEqual([
      { modelId: 'old-vector-model', slot: 'embedding', status: 'invalid' }
    ]);
  });

  it.each(['legacy', 'id', 'invalid-id', 'invalid-name', 'clear-id', 'clear-legacy'] as const)(
    'resolves legacy model updates without overriding canonical selections (%s)',
    async (mode) => {
      const owner = (await getFakeUsers(1)).members[0];
      const previousModels = getCachedSystemModelHandle()!.getAllModels();
      const llm = getModelTestDefaults().llm!;
      setModelTestSnapshot({
        models: previousModels.map((model) =>
          model.modelId === llm.modelId
            ? { ...llm, config: { ...llm.config, vision: true } }
            : model
        )
      });
      try {
        const dataset = await injectRepo(DatasetRepoToken).create({
          data: {
            teamId: String(owner.teamId),
            tmbId: String(owner.tmbId),
            name: 'legacy-update',
            type: DatasetTypeEnum.dataset,
            agentModelId: 'original-agent',
            vlmModelId: 'original-vlm',
            vlmModel: 'original-name'
          }
        });
        const body: UpdateDatasetBody = {
          id: String(dataset._id),
          agentModel: llm.model,
          vlmModel: llm.model
        };
        if (mode === 'id') {
          Object.assign(body, {
            agentModelId: llm.modelId,
            vlmModelId: llm.modelId,
            agentModel: 'missing-legacy',
            vlmModel: 'missing-legacy'
          });
        } else if (mode === 'invalid-id') {
          body.agentModelId = 'missing-id';
        } else if (mode === 'invalid-name') {
          body.agentModel = 'missing-legacy';
        } else if (mode === 'clear-id') {
          body.vlmModelId = null;
        } else if (mode === 'clear-legacy') {
          body.vlmModel = '';
        }
        const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
          auth: owner,
          body
        });
        const updated = await connectionMongo.connection
          .collection('datasets')
          .findOne({ _id: new Types.ObjectId(dataset._id) });
        if (mode === 'invalid-id' || mode === 'invalid-name') {
          expect(res.code).not.toBe(200);
          expect(updated).toMatchObject({
            agentModelId: 'original-agent',
            vlmModelId: 'original-vlm'
          });
        } else {
          expect(res.code).toBe(200);
          expect(updated?.agentModelId).toBe(llm.modelId);
          if (mode === 'clear-id' || mode === 'clear-legacy') {
            expect(updated).not.toHaveProperty('vlmModelId');
            expect(updated).not.toHaveProperty('vlmModel');
          } else {
            expect(updated?.vlmModelId).toBe(llm.modelId);
          }
        }
      } finally {
        setModelTestSnapshot({ models: previousModels });
      }
    }
  );

  it.each([null, '', '   '])(
    'clears only the VLM including its legacy field (%s)',
    async (vlmModelId) => {
      const users = await getFakeUsers(1);
      const owner = users.members[0];
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: {
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          name: 'clear-vlm',
          type: DatasetTypeEnum.dataset,
          agentModelId: 'preserve-agent',
          vectorModelId: 'preserve-vector',
          vlmModelId: 'deleted-vlm',
          vlmModel: 'old-vision'
        }
      });
      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), vlmModelId }
      });
      expect(res.code).toBe(200);
      const updated = await connectionMongo.connection
        .collection('datasets')
        .findOne({ _id: new Types.ObjectId(dataset._id) });
      expect(updated).not.toHaveProperty('vlmModelId');
      expect(updated).not.toHaveProperty('vlmModel');
      expect(updated).toMatchObject({
        agentModelId: 'preserve-agent',
        vectorModelId: 'preserve-vector'
      });
    }
  );

  it('leaves VLM references untouched when the update omits the field', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'keep',
        type: DatasetTypeEnum.dataset,
        vlmModelId: 'original-id',
        vlmModel: 'original-name'
      }
    });
    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), name: 'renamed' }
    });
    expect(res.code).toBe(200);
    expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).toMatchObject({
      vlmModelId: 'original-id',
      vlmModel: 'original-name'
    });
  });

  it.each([null, '', '   '])('rejects clearing text and embedding models (%s)', async (modelId) => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'required-model',
        type: DatasetTypeEnum.dataset,
        agentModelId: 'original-agent'
      }
    });
    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), agentModelId: modelId } as any
    });
    expect(res.code).not.toBe(200);
    expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).toMatchObject({
      agentModelId: 'original-agent'
    });
    expect(
      RebuildEmbeddingBodySchema.safeParse({
        datasetId: String(dataset._id),
        vectorModelId: modelId
      }).success
    ).toBe(false);
  });
  beforeEach(async () => {
    // Clean up any datasets created during tests
    await connectionMongo.connection.collection('datasets').deleteMany({});
  });

  it('should return 200 when update dataset with token auth', async () => {
    const users = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    // Create a dataset via DAL repo for testing update
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(users.members[0].teamId),
        tmbId: String(users.members[0].tmbId),
        name: 'old-name',
        type: DatasetTypeEnum.dataset,
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: users.members[0],
      body: {
        id: String(dataset._id),
        name: 'updated-name'
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updatedDataset = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updatedDataset?.name).toBe('updated-name');
    expect(updatedDataset?.updateTime.getTime()).toBeGreaterThan(
      new Date('2026-01-01T00:00:00.000Z').getTime()
    );
  });

  it('should return 200 when update dataset with API Key auth (#7006)', async () => {
    const users = await getFakeUsers(1);

    // Create a dataset
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(users.members[0].teamId),
        tmbId: String(users.members[0].tmbId),
        name: 'old-name',
        type: DatasetTypeEnum.dataset
      }
    });

    // Verify authType is not apikey - this test ensures authApiKey flag is respected
    // by the parseHeaderCert mock which grants access based on the auth object
    const apikeyAuth = {
      ...users.members[0],
      authType: AuthUserTypeEnum.apikey,
      apikey: 'test-api-key'
    };

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: apikeyAuth,
      body: {
        id: String(dataset._id),
        name: 'updated-by-apikey'
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
  });

  it('keeps an independent dataset isolated when moved into a shared folder', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: DatasetTypeEnum.folder
    });
    await setDatasetCollaborators({
      datasetId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-dataset',
      type: DatasetTypeEnum.dataset
    });
    await injectRepo(DatasetRepoToken).setInheritPermission({
      id: dataset._id,
      inheritPermission: false
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    // 移动不改变自身继承状态：独立态移动后仍独立
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(false);
    // 独立态移动不合并目标父级：快照保持不变
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(dataset._id),
        resourceType: PerResourceTypeEnum.dataset
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );
  });

  it('merges the target folder collaborators when an inheriting dataset is moved', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'target-folder',
      type: DatasetTypeEnum.folder
    });
    await setDatasetCollaborators({
      datasetId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'inheriting-dataset',
      type: DatasetTypeEnum.dataset
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(String(updated?.parentId)).toBe(String(target._id));
    expect(updated?.inheritPermission).toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(dataset._id),
        resourceType: PerResourceTypeEnum.dataset
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ])
    );
  });

  it.each([null, ''])(
    'keeps an independent dataset isolated when moved back to the dataset root (%s) and enforces team create permission',
    async (rootParentId) => {
      const { owner, members } = await getFakeUsers(1);
      const member = members[0];
      const teamId = String(owner.teamId);

      const folder = await createDatasetWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'folder',
        type: DatasetTypeEnum.folder
      });
      await setDatasetCollaborators({
        datasetId: String(folder._id),
        teamId,
        type: folder.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: OwnerRoleVal }
        ]
      });
      const dataset = await createDatasetWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name: 'independent-dataset',
        type: DatasetTypeEnum.dataset
      });
      await setDatasetCollaborators({
        datasetId: String(dataset._id),
        teamId,
        type: dataset.type,
        collaborators: [
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ]
      });
      await injectRepo(DatasetRepoToken).moveById({
        id: dataset._id,
        parentId: String(folder._id),
        inheritPermission: false
      });

      const denied = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: member,
        body: { id: String(dataset._id), parentId: rootParentId }
      });
      expect(denied.code).not.toBe(200);

      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), parentId: rootParentId }
      });

      expect(res.error).toBeUndefined();
      expect(res.code).toBe(200);
      const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
      expect(updated?.parentId ?? null).toBeNull();
      expect(updated?.inheritPermission).toBe(false);
      await expect(
        getResourceOwnedClbs({
          teamId,
          resourceId: String(dataset._id),
          resourceType: PerResourceTypeEnum.dataset
        }).then(toPermissionRows)
      ).resolves.toEqual(
        toPermissionRows([
          { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
          { tmbId: String(member.tmbId), permission: ReadRoleVal }
        ])
      );
    }
  );

  it('rebases nested Dataset folder paths when an independent folder moves to root', async () => {
    const { owner } = await getFakeUsers(1);
    const rootFolder = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'root-folder',
        type: DatasetTypeEnum.folder,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });
    const movingFolder = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'moving-folder',
        type: DatasetTypeEnum.folder,
        parentId: rootFolder._id,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        inheritPermission: false,
        ancestorIds: [rootFolder._id]
      }
    });
    const childFolder = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'child-folder',
        type: DatasetTypeEnum.folder,
        parentId: movingFolder._id,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        ancestorIds: [rootFolder._id, movingFolder._id]
      }
    });
    const leaf = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'leaf-dataset',
        type: DatasetTypeEnum.dataset,
        parentId: childFolder._id,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      }
    });

    const response = await Call(updateHandler, {
      auth: owner,
      body: { id: String(movingFolder._id), parentId: null }
    });
    expect(response.error).toBeUndefined();
    expect(await injectRepo(DatasetRepoToken).findById({ id: movingFolder._id })).toMatchObject({
      parentId: null,
      ancestorIds: []
    });
    const updatedChildFolder = await injectRepo(DatasetRepoToken).findById({ id: childFolder._id });
    expect(String(updatedChildFolder?.parentId)).toBe(String(movingFolder._id));
    expect(updatedChildFolder?.ancestorIds?.map(String)).toEqual([String(movingFolder._id)]);
    expect(
      await connectionMongo.connection
        .collection('datasets')
        .findOne({ _id: new Types.ObjectId(leaf._id) })
    ).not.toHaveProperty('ancestorIds');
  });

  it('rebases inherited Dataset folder paths when a folder moves under another tree', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const createFolder = (name: string) =>
      createDatasetWithOwnerSnapshot({
        teamId,
        tmbId: String(owner.tmbId),
        name,
        type: DatasetTypeEnum.folder
      });
    const targetRoot = await createFolder('target-root');
    const targetParent = await createFolder('target-parent');
    await injectRepo(DatasetRepoToken).moveById({
      id: targetParent._id,
      parentId: targetRoot._id,
      ancestorIds: [targetRoot._id]
    });
    const sourceRoot = await createFolder('source-root');
    const movingFolder = await createFolder('moving-folder');
    await injectRepo(DatasetRepoToken).moveById({
      id: movingFolder._id,
      parentId: sourceRoot._id,
      ancestorIds: [sourceRoot._id]
    });
    const descendant = await createFolder('descendant-folder');
    await injectRepo(DatasetRepoToken).moveById({
      id: descendant._id,
      parentId: movingFolder._id,
      ancestorIds: [sourceRoot._id, movingFolder._id]
    });

    const response = await Call(updateHandler, {
      auth: owner,
      body: { id: String(movingFolder._id), parentId: String(targetParent._id) }
    });
    expect(response.error).toBeUndefined();

    const moved = await injectRepo(DatasetRepoToken).findById({ id: movingFolder._id });
    const movedDescendant = await injectRepo(DatasetRepoToken).findById({ id: descendant._id });
    expect(moved?.ancestorIds?.map(String)).toEqual([
      String(targetRoot._id),
      String(targetParent._id)
    ]);
    expect(movedDescendant?.ancestorIds?.map(String)).toEqual([
      String(targetRoot._id),
      String(targetParent._id),
      String(movingFolder._id)
    ]);
    expect(String(movedDescendant?.parentId)).toBe(String(movingFolder._id));
  });

  it('does not re-materialize collection permissions when an independent dataset is moved', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    const target = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'shared-folder',
      type: DatasetTypeEnum.folder
    });
    await setDatasetCollaborators({
      datasetId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'independent-dataset',
      type: DatasetTypeEnum.dataset
    });
    await injectRepo(DatasetRepoToken).setInheritPermission({
      id: dataset._id,
      inheritPermission: false
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });
    await enableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    // 独立态 dataset 的有效 clbs 未变，collection 快照无需（也不应）重物化
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );
  });

  it('re-materializes collection permissions when the dataset is moved', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    // Target folder is readable by a team member, so the dataset ACL changes on move
    const target = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'shared-folder',
      type: DatasetTypeEnum.folder
    });
    await setDatasetCollaborators({
      datasetId: String(target._id),
      teamId,
      type: target.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    // Root dataset with one root collection, collection permissions enabled
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'dataset',
      type: DatasetTypeEnum.dataset
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });
    await enableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });

    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), parentId: String(target._id) }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    // Dataset effective clbs changed, so the root collection snapshot is re-materialized in the same move
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([
        { tmbId: String(member.tmbId), permission: ReadRoleVal },
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal }
      ])
    );
  });

  it('does not touch training jobs when updating dataset models', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const llm = getModelTestDefaults().llm!;
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'model-update-dataset',
        type: DatasetTypeEnum.dataset,
        agentModelId: 'original-agent'
      }
    });

    const fixedLockTime = new Date('2026-05-01T12:00:00Z');
    const trainingJobId = new Types.ObjectId();
    const legacyTrainingCollection = getLegacyDatasetTrainingCollection();
    await legacyTrainingCollection.insertOne({
      _id: trainingJobId,
      teamId: new Types.ObjectId(owner.teamId),
      tmbId: new Types.ObjectId(owner.tmbId),
      datasetId: new Types.ObjectId(String(dataset._id)),
      collectionId: new Types.ObjectId(),
      billId: 'bill-1',
      mode: TrainingModeEnum.qa,
      retryCount: 1,
      lockTime: fixedLockTime,
      expireAt: new Date()
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), agentModelId: llm.modelId }
    });

    expect(res.code).toBe(200);

    const savedDataset = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(savedDataset?.agentModelId).toBe(llm.modelId);

    const afterJob = await legacyTrainingCollection.findOne({ _id: trainingJobId });
    expect(afterJob?.retryCount).toBe(1);
    expect(afterJob?.lockTime).toBeInstanceOf(Date);
    expect(afterJob?.lockTime?.toISOString()).toBe(fixedLockTime.toISOString());
  });

  it('write 协作者不能更新知识库信息，manage 可以', async () => {
    const { owner, members } = await getFakeUsers(2);
    const [writeMember, manageMember] = members;
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'update-permission-dataset',
      type: DatasetTypeEnum.dataset
    });
    await setDatasetCollaborators({
      datasetId: String(dataset._id),
      teamId,
      type: dataset.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(writeMember.tmbId), permission: WriteRoleVal },
        { tmbId: String(manageMember.tmbId), permission: ManageRoleVal }
      ]
    });

    const denied = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: writeMember,
      body: { id: String(dataset._id), name: 'renamed-by-write' }
    });
    expect(denied.code).not.toBe(200);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.name).toBe(
      'update-permission-dataset'
    );

    const allowed = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: manageMember,
      body: { id: String(dataset._id), name: 'renamed-by-manage' }
    });
    expect(allowed.code).toBe(200);
    expect((await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.name).toBe(
      'renamed-by-manage'
    );
  });

  it('rejects moving a root dataset when the member only has read permission on it', async () => {
    const { owner, members } = await getFakeUsers(1);
    const member = members[0];
    const teamId = String(owner.teamId);

    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.team,
      teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'root-dataset',
      type: DatasetTypeEnum.dataset
    });
    await setDatasetCollaborators({
      datasetId: String(dataset._id),
      teamId,
      type: dataset.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(member.tmbId), permission: ReadRoleVal }
      ]
    });

    const memberFolder = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(member.tmbId),
      name: 'member-folder',
      type: DatasetTypeEnum.folder
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: member,
      body: { id: String(dataset._id), parentId: String(memberFolder._id) }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(DatasetErrEnum.unAuthDataset);

    const unchanged = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(unchanged?.parentId ?? null).toBeNull();
  });
});

describe('dataset permission sync switch', () => {
  beforeEach(() => {
    enqueueDatasetPermissionSync.mockClear();
    beforeUpdateTransaction.current = null;
  });

  const permissionSyncBody = {
    apiDatasetServer: {
      apiServer: { baseUrl: 'https://example.com' },
      permissionSync: true
    }
  };

  it('publishes collection permissions together with the managed config and enqueues a full sync', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'permission-sync-dataset',
      type: DatasetTypeEnum.dataset
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), ...permissionSyncBody }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);

    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.apiDatasetServer?.permissionSync).toBe(true);
    expect(updated?.collectionPermissionEnabled).toBe(true);

    // 开启即产生完整快照：读取层只查自身 ACL，没有快照的节点对所有人不可见
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );

    expect(enqueueDatasetPermissionSync).toHaveBeenCalledWith({
      datasetId: String(dataset._id)
    });
  });

  it('托管任务登记后请求中断，只记录已经提交的普通配置', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'before',
      type: DatasetTypeEnum.dataset
    });
    const run = vi
      .spyOn(permissionSwitch, 'runPermissionSwitch')
      .mockRejectedValueOnce(new Error('interrupted'));
    try {
      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id: dataset._id, name: 'after', ...permissionSyncBody }
      });
      expect(res.code).not.toBe(200);
      expect(await injectRepo(DatasetRepoToken).findById({ id: dataset._id })).toMatchObject({
        name: 'after',
        collectionPermissionTask: { enable: true }
      });
      const logs = await findTeamAuditDocs({
        teamId,
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE
      });
      expect(logs.map((log) => log.metadata?.changeItem)).toEqual([
        'account_team:dataset_config_item_name'
      ]);
      expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
    } finally {
      run.mockRestore();
    }
  });

  it('repairs an enabled-permission-sync dataset whose collection flag is still off', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    // 异常组合：permissionSync 已开但 collection 权限未开（历史数据 / 直写绕过）
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: String(owner.tmbId),
        name: 'sync-without-flag',
        type: DatasetTypeEnum.dataset,
        apiDatasetServer: permissionSyncBody.apiDatasetServer
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), name: 'renamed' }
    });

    expect(res.code).toBe(200);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))
        ?.collectionPermissionEnabled
    ).toBe(true);
    expect(enqueueDatasetPermissionSync).toHaveBeenCalledWith({
      datasetId: String(dataset._id)
    });
  });

  it('re-enables collection permissions when a concurrent disable commits after the config snapshot', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'stale-switch-dataset',
      type: DatasetTypeEnum.dataset
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });
    // 读取侧快照看到「开关已开」；随后并发请求关闭开关并清空 ACL，再轮到本次更新提交
    await enableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });
    beforeUpdateTransaction.current = async () => {
      await disableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });
    };

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), ...permissionSyncBody }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.apiDatasetServer?.permissionSync).toBe(true);
    // 托管开启 ⇒ 开关必须为 on 且快照完整，否则同步结果与读取路径都失去依据
    expect(updated?.collectionPermissionEnabled).toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(owner.tmbId), permission: OwnerRoleVal }])
    );
    expect(enqueueDatasetPermissionSync).toHaveBeenCalledWith({
      datasetId: String(dataset._id)
    });
  });

  it('does not re-enable collection permissions when a partial patch writes no config', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'empty-patch-race',
      type: DatasetTypeEnum.dataset
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });
    // 读取侧快照：托管开启且文件权限已开
    await injectRepo(DatasetRepoToken).updateConfigById({
      id: dataset._id,
      data: { apiDatasetServerPatch: permissionSyncBody.apiDatasetServer }
    });
    await enableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });

    // 并发请求 B 退出托管并关闭文件权限；随后 A 才拿到锁
    beforeUpdateTransaction.current = async () => {
      await injectRepo(DatasetRepoToken).updateConfigById({
        id: dataset._id,
        data: { apiDatasetServerPatch: { permissionSync: false } }
      });
      await disableDatasetCollectionPermissions({ teamId, datasetId: String(dataset._id) });
    };

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), name: 'renamed', apiDatasetServer: {} }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.name).toBe('renamed');
    // 空 patch 不产生配置写入：必须沿用锁后的关闭状态，而不是旧快照里的开启意图
    expect(updated?.apiDatasetServer?.permissionSync).toBe(false);
    expect(updated?.collectionPermissionEnabled).not.toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual([]);
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });

  it('lets a root user update and enable managed mode on another team dataset', async () => {
    const root = await getRootUser();
    const otherTeamOwner = await getUser('other-team-owner');
    const teamId = String(otherTeamOwner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(otherTeamOwner.tmbId),
      name: 'cross-team-dataset',
      type: DatasetTypeEnum.dataset
    });
    const collection = await createCollectionDoc({
      teamId,
      tmbId: String(otherTeamOwner.tmbId),
      datasetId: String(dataset._id),
      name: 'file',
      type: DatasetCollectionTypeEnum.file
    });

    const pausedFolder = await createCollectionDoc({
      teamId,
      tmbId: String(otherTeamOwner.tmbId),
      datasetId: String(dataset._id),
      name: 'paused-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'folder-paused',
      syncChildren: false
    });

    // root 的 header team 与 dataset 归属团队不同：锁库、物化与 syncAll 恢复目录都必须按 dataset 团队作用域
    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: root,
      body: { id: String(dataset._id), name: 'renamed', syncAll: true, ...permissionSyncBody }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.name).toBe('renamed');
    expect(updated?.syncAll).toBe(true);
    expect(updated?.collectionPermissionEnabled).toBe(true);
    const resumedFolder = await injectRepo(DatasetCollectionRepoToken).findById({
      id: pausedFolder._id
    });
    expect(resumedFolder?.syncChildren).toBe(true);
    await expect(
      getResourceOwnedClbs({
        teamId,
        resourceId: String(collection._id),
        resourceType: PerResourceTypeEnum.collection
      }).then(toPermissionRows)
    ).resolves.toEqual(
      toPermissionRows([{ tmbId: String(otherTeamOwner.tmbId), permission: OwnerRoleVal }])
    );
    expect(enqueueDatasetPermissionSync).toHaveBeenCalledWith({
      datasetId: String(dataset._id)
    });
  });

  it('accepts a partial patch that only flips permissionSync when apiServer already exists', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'partial-patch',
        type: DatasetTypeEnum.dataset,
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), apiDatasetServer: { permissionSync: true } }
    });

    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.apiDatasetServer?.permissionSync).toBe(true);
    expect(updated?.apiDatasetServer?.apiServer?.baseUrl).toBe('https://example.com');
    expect(updated?.collectionPermissionEnabled).toBe(true);
  });

  it('rejects permissionSync when the merged config still has no apiServer', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'no-api-server',
      type: DatasetTypeEnum.dataset
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), apiDatasetServer: { permissionSync: true } }
    });

    expect(res.code).not.toBe(200);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.apiDatasetServer
        ?.permissionSync
    ).toBe(undefined);
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });

  it('accepts an empty apiDatasetServer patch on a dataset without API config', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'empty-patch',
      type: DatasetTypeEnum.dataset
    });

    // 空对象按既有契约不产生写入：不能因为「仍无配置」而拒绝同请求里的名称修改
    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), name: 'renamed', apiDatasetServer: {} }
    });

    expect(res.code).toBe(200);
    const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    expect(updated?.name).toBe('renamed');
    expect(updated?.apiDatasetServer).toBeUndefined();
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });

  it('rejects permissionSync on a folder dataset', async () => {
    const { owner } = await getFakeUsers(1);
    const folder = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'folder',
      type: DatasetTypeEnum.folder
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(folder._id),
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });

    expect(res.code).not.toBe(200);
    const stored = await injectRepo(DatasetRepoToken).findById({ id: folder._id });
    expect(stored?.apiDatasetServer).toBeUndefined();
    expect(stored?.collectionPermissionEnabled).not.toBe(true);
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });

  it('allows clearing a legacy permissionSync flag left on a folder dataset', async () => {
    const { owner } = await getFakeUsers(1);
    const folder = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'legacy-folder',
        type: DatasetTypeEnum.folder,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(folder._id), apiDatasetServer: { permissionSync: false } }
    });

    expect(res.code).toBe(200);
    const stored = await injectRepo(DatasetRepoToken).findById({ id: folder._id });
    expect(stored?.apiDatasetServer?.permissionSync).toBe(false);
    expect(stored?.collectionPermissionEnabled).not.toBe(true);
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });

  it('does not enqueue again once the switch and the flag are both on', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'already-on',
      type: DatasetTypeEnum.dataset
    });

    await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), ...permissionSyncBody }
    });
    expect(enqueueDatasetPermissionSync).toHaveBeenCalledTimes(1);

    enqueueDatasetPermissionSync.mockClear();
    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), ...permissionSyncBody, name: 'renamed' }
    });

    expect(res.code).toBe(200);
    expect(enqueueDatasetPermissionSync).not.toHaveBeenCalled();
  });
});

describe('dataset api file updateTime source invalidation', () => {
  const createApiFileCollection = async ({
    teamId,
    tmbId,
    datasetId,
    type = DatasetCollectionTypeEnum.apiFile,
    metadata
  }: {
    teamId: string;
    tmbId: string;
    datasetId: string;
    type?: DatasetCollectionTypeEnum;
    metadata: Record<string, unknown>;
  }) => {
    const [created] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'doc',
          nameSortKey: buildDatasetCollectionNameSortKey('doc'),
          type,
          metadata
        }
      ]
    });
    return created;
  };

  const readApiFileCollection = (datasetId: string, collectionId: string) =>
    injectRepo(DatasetCollectionRepoToken).findById({
      id: String(collectionId),
      datasetId
    });

  it('changes the API address: does not rewrite collection time markers', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId,
        name: 'source-change',
        type: DatasetTypeEnum.dataset,
        apiDatasetServer: { apiServer: { baseUrl: 'https://old.example.com' } }
      }
    });
    // 标记自带来源指纹：来源变化后由下一轮预筛判失效，配置更新本身不再写全库
    const metadata = {
      [API_FILE_UPDATE_TIME_METADATA_KEY]: '1700000000000',
      [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://old.example.com|',
      other: 'keep'
    };
    const collection = await createApiFileCollection({
      teamId,
      tmbId,
      datasetId: String(dataset._id),
      metadata
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        apiDatasetServer: { apiServer: { baseUrl: 'https://new.example.com' } }
      }
    });
    expect(res.code).toBe(200);

    const updated = await readApiFileCollection(String(dataset._id), collection._id);
    expect(updated?.metadata).toEqual(metadata);
  });

  it('rotating only the authorization keeps time markers untouched', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId,
        name: 'token-rotation',
        type: DatasetTypeEnum.dataset,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com', authorization: 'Bearer old' }
        }
      }
    });
    // token 不参与来源身份，轮换凭据不应触发全库重读
    const metadata = {
      [API_FILE_UPDATE_TIME_METADATA_KEY]: '1700000000000',
      [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://example.com|'
    };
    const collection = await createApiFileCollection({
      teamId,
      tmbId,
      datasetId: String(dataset._id),
      metadata
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        // baseUrl 不变（patch schema 要求提交完整 apiServer），只轮换凭据
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com', authorization: 'Bearer new' }
        }
      }
    });
    expect(res.code).toBe(200);

    const updated = await readApiFileCollection(String(dataset._id), collection._id);
    expect(updated?.metadata).toEqual(metadata);
  });

  it('keeps confirmed times when only the name or permissionSync changes', async () => {
    const { owner } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId,
        name: 'same-source',
        type: DatasetTypeEnum.dataset,
        apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
      }
    });
    const collection = await createApiFileCollection({
      teamId,
      tmbId,
      datasetId: String(dataset._id),
      metadata: {
        [API_FILE_UPDATE_TIME_METADATA_KEY]: '1700000000000',
        [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: 'https://example.com|'
      }
    });

    const renamed = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), name: 'renamed' }
    });
    expect(renamed.code).toBe(200);
    expect(
      (await readApiFileCollection(String(dataset._id), collection._id))?.metadata?.[
        API_FILE_UPDATE_TIME_METADATA_KEY
      ]
    ).toBe('1700000000000');

    const enabled = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), apiDatasetServer: { permissionSync: true } }
    });
    expect(enabled.code).toBe(200);
    const enabledCollection = await readApiFileCollection(String(dataset._id), collection._id);
    expect(enabledCollection?.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY]).toBe('1700000000000');
    expect(enabledCollection?.metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]).toBe(
      'https://example.com|'
    );
  });
});

it('defers website re-chunking until sync and keeps it pending across repeated saves', async () => {
  const { root, scope } = await createDatasetCollectionFixture();
  const { datasetId, collectionId } = scope;
  const models = getModelTestDefaults();
  await connectionMongo.connection.collection('datasets').updateOne(
    { _id: new Types.ObjectId(datasetId) },
    {
      $set: {
        type: DatasetTypeEnum.websiteDataset,
        websiteConfig: { url: 'https://docs.example.org' },
        agentModelId: models.llm!.modelId,
        vectorModelId: models.embedding!.modelId,
        chunkSettings: { chunkSettingMode: 'custom', chunkSize: 512 }
      }
    }
  );
  const repo = injectRepo(DatasetRepoToken);
  const save = async (chunkSize: number) => {
    const res = await Call(updateHandler, {
      auth: root,
      body: { id: datasetId, chunkSettings: { chunkSettingMode: 'custom', chunkSize } }
    });
    expect(res.code).toBe(200);
    return repo.findById({ id: datasetId });
  };

  expect(await save(512)).not.toHaveProperty('websiteRebuildPending', true);
  expect(await save(1024)).toMatchObject({
    chunkSettings: { chunkSize: 1024 },
    websiteRebuildPending: true
  });
  expect(await save(1024)).toMatchObject({ websiteRebuildPending: true });
  expect(await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId })).toBeTruthy();
});

describe('update dataset audit', () => {
  /**
   * 审计是 fire-and-forget 写入，接口返回时可能还没落库；
   * 这里轮询到期望条数再断言，避免用 sleep 固定等待导致偶发失败。
   */
  const waitForAuditLogs = async (teamId: string, expected: number) => {
    for (let i = 0; i < 50; i++) {
      const logs = await findTeamAuditDocs(
        {
          teamId,
          event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE
        },
        { sort: { _id: 1 } }
      );
      if (logs.length >= expected) return logs;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return [];
  };

  const readAuditLogs = async (teamId: string) =>
    findTeamAuditDocs(
      { teamId, event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE },
      { sort: { _id: 1 } }
    );

  it('writes one audit log per changed config item', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'audit-old-name',
        intro: 'old intro',
        type: DatasetTypeEnum.dataset
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        name: 'audit-new-name',
        intro: 'new intro'
      }
    });

    expect(res.code).toBe(200);

    const logs = await waitForAuditLogs(owner.teamId, 2);
    expect(logs).toHaveLength(2);
    expect(logs.map((log) => log.resources?.map((resource) => String(resource.id)))).toEqual([
      [String(dataset._id)],
      [String(dataset._id)]
    ]);

    // 每个配置项单独成条，字段名走 i18n key，值保留「旧 → 新」可比对文本
    expect(logs.map((log) => log.metadata?.changeItem)).toEqual([
      'account_team:dataset_config_item_name',
      'account_team:dataset_config_item_intro'
    ]);
    expect(logs[0].metadata).toMatchObject({
      datasetName: 'audit-new-name',
      oldValue: 'audit-old-name',
      newValue: 'audit-new-name'
    });
    expect(logs[1].metadata).toMatchObject({
      oldValue: 'old intro',
      newValue: 'new intro'
    });
    expect(String(logs[0].tmbId)).toBe(owner.tmbId);
  });

  it('does not write audit logs when submitted values equal the stored ones', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'unchanged-name',
        intro: 'unchanged intro',
        type: DatasetTypeEnum.dataset
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        name: 'unchanged-name',
        intro: 'unchanged intro'
      }
    });

    expect(res.code).toBe(200);
    // 前端回传原值不应产生噪声日志
    expect(await readAuditLogs(owner.teamId)).toHaveLength(0);
  });

  it('writes model display names instead of raw model ids', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const previousModels = getCachedSystemModelHandle()!.getAllModels();
    const llm = getModelTestDefaults().llm!;
    // 造一个带自定义展示名的模型目录条目，验证审计写的是 name 而不是 modelId
    const customModel = {
      ...llm,
      modelId: new Types.ObjectId().toHexString(),
      model: 'audit-custom-model',
      name: '审计用自定义模型'
    };
    setModelTestSnapshot({ models: [...previousModels, customModel] });
    try {
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: {
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          name: 'audit-model-name',
          type: DatasetTypeEnum.dataset,
          agentModelId: llm.modelId
        }
      });

      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: {
          id: String(dataset._id),
          agentModelId: customModel.modelId
        }
      });

      expect(res.code).toBe(200);

      const logs = await waitForAuditLogs(owner.teamId, 1);
      expect(logs).toHaveLength(1);
      expect(logs[0].metadata?.changeItem).toBe('account_team:dataset_config_item_agentModel');
      // 审计展示的是模型名，不能出现一串 ObjectId
      expect(logs[0].metadata?.newValue).toBe('审计用自定义模型');
      expect(logs[0].metadata?.oldValue).toBe(llm.name);
      expect(JSON.stringify(logs[0].metadata)).not.toContain(customModel.modelId);
      expect(JSON.stringify(logs[0].metadata)).not.toContain(llm.modelId);
    } finally {
      setModelTestSnapshot({ models: previousModels });
    }
  });

  it('logs agent and VLM model changes when distinct IDs share one display name', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const previousModels = getCachedSystemModelHandle()!.getAllModels();
    const llm = getModelTestDefaults().llm!;
    const sharedName = '审核用同名模型';
    const oldModel = {
      ...llm,
      modelId: new Types.ObjectId().toHexString(),
      model: 'audit-old-model',
      name: sharedName,
      config: { ...llm.config, vision: true }
    };
    const newModel = {
      ...llm,
      modelId: new Types.ObjectId().toHexString(),
      model: 'audit-new-model',
      name: sharedName,
      config: { ...llm.config, vision: true }
    };
    setModelTestSnapshot({ models: [...previousModels, oldModel, newModel] });

    try {
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: {
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          name: 'audit-same-model-name',
          type: DatasetTypeEnum.dataset,
          agentModelId: oldModel.modelId,
          vlmModelId: oldModel.modelId
        }
      });

      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: {
          id: String(dataset._id),
          agentModelId: newModel.modelId,
          vlmModelId: newModel.modelId
        }
      });

      expect(res.code).toBe(200);

      const logs = await waitForAuditLogs(owner.teamId, 2);
      expect(logs).toHaveLength(2);
      expect(logs.map((log) => log.metadata?.changeItem)).toEqual([
        'account_team:dataset_config_item_agentModel',
        'account_team:dataset_config_item_vlmModel'
      ]);
      expect(logs.map((log) => [log.metadata?.oldValue, log.metadata?.newValue])).toEqual([
        [sharedName, sharedName],
        [sharedName, sharedName]
      ]);
      expect(JSON.stringify(logs)).not.toContain(oldModel.modelId);
      expect(JSON.stringify(logs)).not.toContain(newModel.modelId);
    } finally {
      setModelTestSnapshot({ models: previousModels });
    }
  });

  it('never leaks a raw model id when the stored model no longer exists', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const previousModels = getCachedSystemModelHandle()!.getAllModels();
    const llm = getModelTestDefaults().llm!;
    const deletedModelId = new Types.ObjectId().toHexString();

    // 模拟「原模型已被删除」的历史知识库：库里只剩一串 modelId
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'audit-deleted-model',
        type: DatasetTypeEnum.dataset,
        agentModelId: deletedModelId
      }
    });

    try {
      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), agentModelId: llm.modelId }
      });

      expect(res.code).toBe(200);

      const logs = await waitForAuditLogs(owner.teamId, 1);
      expect(logs).toHaveLength(1);
      // 旧值查不到模型时退回占位 i18n key（由前端按语言翻译），而不是把 ObjectId 写进日志
      expect(logs[0].metadata?.oldValue).toBe('common:UnKnow');
      expect(logs[0].metadata?.newValue).toBe(llm.name);
      expect(JSON.stringify(logs[0].metadata)).not.toContain(deletedModelId);
    } finally {
      setModelTestSnapshot({ models: previousModels });
    }
  });

  it('records a VLM clear with its old display name and an empty new value', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const previousModels = getCachedSystemModelHandle()!.getAllModels();
    const llm = getModelTestDefaults().llm!;
    const visionModel = {
      ...llm,
      modelId: new Types.ObjectId().toHexString(),
      model: 'audit-clear-vlm',
      name: '可读图片模型',
      config: { ...llm.config, vision: true }
    };
    setModelTestSnapshot({ models: [...previousModels, visionModel] });

    try {
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: {
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          name: 'audit-clear-vlm',
          type: DatasetTypeEnum.dataset,
          vlmModelId: visionModel.modelId,
          vlmModel: visionModel.model
        }
      });

      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), vlmModelId: null }
      });

      expect(res.code).toBe(200);
      const logs = await waitForAuditLogs(owner.teamId, 1);
      expect(logs).toHaveLength(1);
      expect(logs[0].metadata).toMatchObject({
        changeItem: 'account_team:dataset_config_item_vlmModel',
        oldValue: '可读图片模型',
        newValue: '-'
      });
      expect(JSON.stringify(logs[0].metadata)).not.toContain(visionModel.modelId);

      const updatedDataset = await connectionMongo.connection
        .collection('datasets')
        .findOne({ _id: new Types.ObjectId(dataset._id) });
      expect(updatedDataset).not.toHaveProperty('vlmModelId');
      expect(updatedDataset).not.toHaveProperty('vlmModel');
    } finally {
      setModelTestSnapshot({ models: previousModels });
    }
  });

  it('保存入库路径，旧客户端省略字段时保留，显式关闭时清除', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const repo = injectRepo(DatasetRepoToken);
    const dataset = await repo.create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'website-path',
        type: DatasetTypeEnum.websiteDataset
      }
    });
    const id = String(dataset._id);
    const url = 'https://doc.example.com';
    const save = async (saveUrlPrefix?: string | null) => {
      const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id, websiteConfig: { url, selector: 'article', saveUrlPrefix } }
      });
      expect(res.code).toBe(200);
      return (await repo.findById({ id }))?.websiteConfig;
    };
    const prefix = `${url}/hap`;
    expect((await save(prefix))?.saveUrlPrefix).toBe(prefix);
    expect((await save())?.saveUrlPrefix).toBe(prefix);
    expect(await save(null)).toEqual({ url, selector: 'article' });
  });

  it('splits object config into changed fields instead of dumping raw json', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'audit-website',
        type: DatasetTypeEnum.websiteDataset,
        websiteConfig: {
          url: 'https://doc.example.com/guide',
          selector: 'body'
        }
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        websiteConfig: {
          url: 'https://doc.example.com/guide',
          selector: '#content'
        }
      }
    });

    expect(res.code).toBe(200);

    const logs = await waitForAuditLogs(owner.teamId, 1);
    // 只有真正变化的字段进日志：url 未变不记录，selector 变化单独一条
    expect(logs).toHaveLength(1);
    expect(logs[0].metadata).toMatchObject({
      changeItem: 'account_team:dataset_config_item_websiteConfig · selector',
      oldValue: 'body',
      newValue: '#content'
    });
    // 子文档 _id（Buffer）不能出现在展示文本里
    expect(JSON.stringify(logs[0].metadata)).not.toContain('buffer');
  });

  it('uses persisted partial API server updates for audits and logs only credential rotations', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const baseUrl = 'https://api.example.com';
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'audit-partial-api-config',
        type: DatasetTypeEnum.apiDataset,
        apiDatasetServer: {
          apiServer: {
            baseUrl,
            authorization: 'Bearer old-secret',
            basePath: '/v1'
          }
        }
      }
    });

    // API update expands only submitted leaf fields; omitted credentials and basePath stay intact.
    const partialRes = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: { id: String(dataset._id), apiDatasetServer: { apiServer: { baseUrl } } }
    });
    expect(partialRes.code).toBe(200);
    expect(await readAuditLogs(owner.teamId)).toHaveLength(0);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.apiDatasetServer
    ).toEqual({
      apiServer: { baseUrl, authorization: 'Bearer old-secret', basePath: '/v1' }
    });

    const rotateRes = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        apiDatasetServer: { apiServer: { baseUrl, authorization: 'Bearer new-secret' } }
      }
    });
    expect(rotateRes.code).toBe(200);

    const logs = await waitForAuditLogs(owner.teamId, 1);
    expect(logs).toHaveLength(1);
    expect(logs[0].metadata).toEqual({
      datasetName: 'audit-partial-api-config',
      changeItem: 'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization'
    });
    expect(JSON.stringify(logs)).not.toContain('old-secret');
    expect(JSON.stringify(logs)).not.toContain('new-secret');
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: dataset._id }))?.apiDatasetServer
    ).toEqual({
      apiServer: { baseUrl, authorization: 'Bearer new-secret', basePath: '/v1' }
    });

    const unchangedRes = await Call<UpdateDatasetBody, Record<string, never>, string>(
      updateHandler,
      {
        auth: owner,
        body: {
          id: String(dataset._id),
          apiDatasetServer: { apiServer: { baseUrl, authorization: 'Bearer new-secret' } }
        }
      }
    );
    expect(unchangedRes.code).toBe(200);
    expect(await readAuditLogs(owner.teamId)).toHaveLength(1);
  });

  it('redacts credentials inside source configuration from audit logs', async () => {
    const owner = (await getFakeUsers(1)).members[0];
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'audit-secret',
        type: DatasetTypeEnum.apiDataset
      }
    });

    const res = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(dataset._id),
        apiDatasetServer: {
          apiServer: {
            baseUrl: 'https://api.example.com',
            authorization: 'Bearer secret-token'
          }
        }
      }
    });

    expect(res.code).toBe(200);

    const logs = await waitForAuditLogs(owner.teamId, 2);
    // 对象型配置拆成叶子字段：baseUrl 与 authorization 各一条
    expect(logs.map((log) => log.metadata?.changeItem)).toEqual([
      'account_team:dataset_config_item_apiDatasetServer · apiServer.baseUrl',
      'account_team:dataset_config_item_apiDatasetServer · apiServer.authorization'
    ]);
    // 凭据字段不写入新旧值，避免凭据原文落库
    expect(JSON.stringify(logs)).not.toContain('secret-token');
    expect(logs[1].metadata?.oldValue).toBeUndefined();
    expect(logs[1].metadata?.newValue).toBeUndefined();
  });
});

it('rejects moving a leaf beneath another leaf without changing its parent', async () => {
  const { owner } = await getFakeUsers(1);
  const props = {
    teamId: String(owner.teamId),
    tmbId: String(owner.tmbId),
    type: DatasetTypeEnum.dataset
  };
  const target = await injectRepo(DatasetRepoToken).create({
    data: { ...props, name: 'leaf-target' }
  });
  const source = await injectRepo(DatasetRepoToken).create({
    data: { ...props, name: 'source' }
  });
  const res = await Call(updateHandler, {
    auth: owner,
    body: { id: String(source._id), parentId: String(target._id) }
  });
  expect(res.error).toBe(CommonErrEnum.invalidParams);
  expect((await injectRepo(DatasetRepoToken).findById({ id: source._id }))?.parentId).toBeNull();
});

describe('update dataset syncAll', () => {
  it('updates syncAll for API datasets with Manage permission and rejects non-API datasets', async () => {
    const { owner, members } = await getFakeUsers(1);
    const writeMember = members[0];
    const teamId = String(owner.teamId);

    const normalDataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId: String(owner.tmbId),
      name: 'normal-dataset',
      type: DatasetTypeEnum.dataset
    });
    const rejectedNormal = await Call<UpdateDatasetBody, Record<string, never>, string>(
      updateHandler,
      {
        auth: owner,
        body: { id: String(normalDataset._id), syncAll: true }
      }
    );
    expect(rejectedNormal.error).toBe(CommonErrEnum.invalidParams);

    const apiDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: String(owner.tmbId),
        name: 'api-dataset-sync-all',
        type: DatasetTypeEnum.apiDataset,
        syncAll: false,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://api.example.com' }
        }
      }
    });
    await setDatasetCollaborators({
      datasetId: String(apiDataset._id),
      teamId,
      type: apiDataset.type,
      collaborators: [
        { tmbId: String(owner.tmbId), permission: OwnerRoleVal },
        { tmbId: String(writeMember.tmbId), permission: WriteRoleVal }
      ]
    });

    const deniedWrite = await Call<UpdateDatasetBody, Record<string, never>, string>(
      updateHandler,
      {
        auth: writeMember,
        body: { id: String(apiDataset._id), syncAll: true }
      }
    );
    expect(deniedWrite.code).not.toBe(200);
    expect((await injectRepo(DatasetRepoToken).findById({ id: apiDataset._id }))?.syncAll).toBe(
      false
    );

    const pausedFolder = await createCollectionDoc({
      teamId,
      tmbId: String(owner.tmbId),
      datasetId: apiDataset._id,
      name: 'paused-api-folder',
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'remote-dir-paused',
      syncChildren: false
    });

    const allowedOwner = await Call<UpdateDatasetBody, Record<string, never>, string>(
      updateHandler,
      {
        auth: owner,
        body: { id: String(apiDataset._id), syncAll: true }
      }
    );
    expect(allowedOwner.code).toBe(200);
    expect((await injectRepo(DatasetRepoToken).findById({ id: apiDataset._id }))?.syncAll).toBe(
      true
    );
    // 开启全量同步时，本知识库内已暂停的子目录会一并恢复自动同步
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: pausedFolder._id }))
        ?.syncChildren
    ).toBe(true);
  });
});

describe('configured move depth', () => {
  it('enforces configured depth for Dataset moves', async () => {
    const folderType = DatasetTypeEnum.folder;
    const { owner } = await getFakeUsers(1);
    const scope = { teamId: String(owner.teamId), tmbId: String(owner.tmbId) };
    const targets: string[] = [];
    for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth; i++) {
      const folder = await injectRepo(DatasetRepoToken).create({
        data: {
          ...scope,
          name: `target-${i}`,
          type: folderType,
          parentId: targets.at(-1) ?? null,
          ancestorIds: [...targets]
        }
      });
      targets.push(String(folder._id));
    }
    const oldParent = await injectRepo(DatasetRepoToken).create({
      data: { ...scope, name: 'old-parent', type: folderType }
    });
    const moving = await injectRepo(DatasetRepoToken).create({
      data: {
        ...scope,
        name: 'moving',
        type: folderType,
        parentId: oldParent._id,
        ancestorIds: [oldParent._id],
        inheritPermission: false
      }
    });
    const child = await injectRepo(DatasetRepoToken).create({
      data: {
        ...scope,
        name: 'child',
        type: folderType,
        parentId: moving._id,
        ancestorIds: [oldParent._id, moving._id],
        inheritPermission: false
      }
    });
    const snapshot = async () =>
      (
        await injectRepo(DatasetRepoToken).listFolderHierarchyNodes({
          teamId: scope.teamId,
          ids: [moving._id, child._id]
        })
      )
        .map(({ _id, parentId, ancestorIds }) => ({ _id, parentId, ancestorIds }))
        .sort((a, b) => a._id.localeCompare(b._id));
    const before = await snapshot();
    const move = (id: string, parentId: string | null) =>
      Call(updateHandler, { auth: owner, body: { id: String(id), parentId } });
    const denied = await move(String(moving._id), targets.at(-2)!);
    expect(denied.error).toBe(CommonErrEnum.folderMoveDepthLimit);
    expect(await snapshot()).toEqual(before);

    const parentIds = targets.slice(0, -2);
    const moved = await move(String(moving._id), parentIds.at(-1) ?? null);
    expect(moved.code).toBe(200);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: moving._id }))?.ancestorIds?.map(String)
    ).toEqual(parentIds);
    expect(
      (await injectRepo(DatasetRepoToken).findById({ id: child._id }))?.ancestorIds?.map(String)
    ).toEqual([...parentIds, String(moving._id)]);
    const leaf = await injectRepo(DatasetRepoToken).create({
      data: {
        ...scope,
        name: 'leaf-at-limit',
        type: DatasetTypeEnum.dataset,
        inheritPermission: false
      }
    });
    expect((await move(String(leaf._id), targets.at(-1)!)).code).toBe(200);
    expect(String((await injectRepo(DatasetRepoToken).findById({ id: leaf._id }))?.parentId)).toBe(
      targets.at(-1)
    );
  });

  it('blocks binding audio/video models on community edition while still allowing explicit clearing', async () => {
    const { owner } = await getFakeUsers(1);
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'community-media-guard',
      type: DatasetTypeEnum.dataset
    });
    const llmId = getModelTestDefaults().llm!.modelId;
    await connectionMongo.connection
      .collection('datasets')
      .updateOne(
        { _id: new Types.ObjectId(dataset._id) },
        { $set: { audioModelId: llmId, videoModelId: llmId } }
      );

    setTestLicenseActive(false);
    try {
      const bindAudio = await Call(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), audioModelId: llmId }
      });
      expect(bindAudio.error).toBe(CommonErrEnum.unAuthFile);

      const bindVideo = await Call(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), videoModelId: llmId }
      });
      expect(bindVideo.error).toBe(CommonErrEnum.unAuthFile);

      const clearBoth = await Call(updateHandler, {
        auth: owner,
        body: { id: String(dataset._id), audioModelId: null, videoModelId: '' }
      });
      expect(clearBoth.code).toBe(200);
      const updated = await injectRepo(DatasetRepoToken).findById({ id: dataset._id });
      expect(updated?.audioModelId).toBeUndefined();
      expect(updated?.videoModelId).toBeUndefined();
    } finally {
      setTestLicenseActive(true);
    }
  });

  it('reopens pending team member leave handover tasks in the same transaction when disabling external permissionSync', async () => {
    const {
      owner,
      members: [leaving, target, isolatedLeaving]
    } = await getFakeUsers(3);
    const teamId = String(owner.teamId);
    const datasetRepo = injectRepo(DatasetRepoToken);
    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: leaving.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: isolatedLeaving.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    const syncedDs = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Disable Sync Reopen Ds',
        type: DatasetTypeEnum.apiDataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    await runInTransaction((tx) =>
      createResourceDefaultCollaborators({
        resource: {
          _id: String(syncedDs._id),
          type: syncedDs.type,
          teamId
        },
        resourceType: PerResourceTypeEnum.dataset,
        tmbId: owner.tmbId,
        tx
      })
    );
    const zeroAclCol = await createCollectionDoc({
      teamId,
      datasetId: syncedDs._id,
      tmbId: leaving.tmbId,
      name: 'zero-acl-owned-by-leaving',
      type: DatasetCollectionTypeEnum.file
    });

    // 模拟 Owner 扫描已经跳过托管库，任务正在处理下一页 ACL。
    const pendingTask = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });
    await taskRepo.claimExecution({
      id: pendingTask._id,
      teamId,
      runId: 'run-acl-page',
      leaseMs: 60_000
    });
    await taskRepo.advanceProgress({
      id: pendingTask._id,
      teamId,
      runId: 'run-acl-page',
      leaseMs: 60_000,
      stage: 'owners',
      expectedCursor: null,
      nextCursor: null
    });
    await taskRepo.advanceProgress({
      id: pendingTask._id,
      teamId,
      runId: 'run-acl-page',
      leaseMs: 60_000,
      stage: 'acls',
      expectedCursor: null,
      nextCursor: new Types.ObjectId().toHexString()
    });

    // 对照：已隔离任务绝不应被关闭托管误重开
    const isolatedTask = await taskRepo.create({
      data: { teamId, tmbId: isolatedLeaving.tmbId, targetTmbId: target.tmbId }
    });
    await taskRepo.claimExecution({
      id: isolatedTask._id,
      teamId,
      runId: 'isolate',
      leaseMs: 60_000
    });
    await taskRepo.isolateTask({
      id: isolatedTask._id,
      runId: 'isolate',
      teamId,
      reason: 'corrupted_keep_isolated'
    });

    // 通过真实 dataset/update API 关闭外部权限托管
    const disableRes = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: syncedDs._id,
        apiDatasetServer: {
          permissionSync: false
        }
      }
    });
    expect(disableRes.error).toBeUndefined();
    expect(disableRes.code).toBe(200);

    // 未完成非隔离任务进度已同事务重置，已隔离任务保持隔离
    const afterDisablePending = await taskRepo.findById({ id: pendingTask._id, teamId });
    expect(afterDisablePending?.stage).toBe('owners');
    expect(afterDisablePending?.cursor).toBeUndefined();
    expect((await taskRepo.findById({ id: isolatedTask._id, teamId }))?.isolatedAt).toBeInstanceOf(
      Date
    );

    // 租约过期后 Worker 接管并重跑阶段 1，完整交接 zeroAclCol 并删除任务
    await connectionMongo.connection
      .collection('team_member_leave_tasks')
      .updateOne(
        { _id: new Types.ObjectId(pendingTask._id) },
        { $set: { leaseUntil: new Date(Date.now() - 60_000) } }
      );
    await processTeamMemberLeaveHandoverTask({ taskId: pendingTask._id, teamId });
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: zeroAclCol._id }))?.tmbId
    ).toBe(target.tmbId);
    expect(await taskRepo.findById({ id: pendingTask._id, teamId })).toBeNull();
  });
});

describe('external dataset updates', () => {
  const unsupportedModels = [
    { vectorModel: 'text-embedding-v4' },
    { vectorModelId: 'vec-model-1' },
    { agentModel: 'gpt-4o-mini' },
    { vlmModel: 'gpt-4o' },
    { audioModelId: 'audio-model-1' },
    { videoModelId: 'video-model-1' }
  ];
  const difyConfig = (
    remoteDatasetId: string,
    apiKey: string | { secret: string },
    baseUrl = 'https://dify.example.com'
  ) => ({
    pluginId: 'dify',
    source: 'system',
    remoteDatasetId,
    secrets: { baseUrl, apiKey }
  });
  const mockDifyPlugin = () =>
    getExternalDatasetPluginDetail.mockResolvedValue({
      pluginId: 'dify',
      type: 'externalDataset',
      version: '1.0.0',
      supportedEvents: ['search', 'validate', 'listDatasets'],
      secretSchema: {
        type: 'object',
        required: ['baseUrl', 'apiKey'],
        properties: {
          baseUrl: { type: 'string' },
          apiKey: { type: 'string', isSecret: true }
        }
      }
    });

  const setupMove = async (externalDatasetConfig?: ExternalDatasetConfigType) => {
    const {
      owner,
      members: [reader]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const folder = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId,
      name: 'Shared folder',
      type: DatasetTypeEnum.folder
    });
    const parentId = String(folder._id);
    const readerPermission = { tmbId: String(reader.tmbId), permission: ReadRoleVal };
    await setDatasetCollaborators({
      datasetId: parentId,
      teamId,
      type: folder.type,
      collaborators: [{ tmbId, permission: OwnerRoleVal }, readerPermission]
    });
    const dataset = await createDatasetWithOwnerSnapshot({
      teamId,
      tmbId,
      name: 'Movable External',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig
    });
    const id = String(dataset._id);
    const permissions = async () =>
      toPermissionRows(
        await getResourceOwnedClbs({
          teamId,
          resourceId: id,
          resourceType: PerResourceTypeEnum.dataset
        })
      );
    const read = () => injectRepo(DatasetRepoToken).findById({ id: dataset._id });
    const move = (patch: Record<string, unknown> = {}) =>
      Call<Record<string, unknown>, Record<string, never>, string>(updateHandler, {
        auth: owner,
        body: { id, parentId, ...patch }
      });
    return { permissions, readerPermission, read, move, parentId };
  };

  it('preserves concurrently rotated secrets on masked update and audits target & credential changes without leaking secrets', async () => {
    mockDifyPlugin();
    const { owner } = await getFakeUsers(1);
    const created = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'External Dify',
      type: DatasetTypeEnum.externalDataset,
      externalDatasetConfig: difyConfig('kb-old', { secret: encryptSecret('sk-old-secret') })
    });
    // 模拟并发：请求 A 已读取旧快照并完成插件详情读取，在进入事务前请求 B 完成密钥轮换。
    beforeUpdateTransaction.current = async () => {
      const rotateRes = await Call<UpdateDatasetBody, Record<string, never>, string>(
        updateHandler,
        {
          auth: owner,
          body: {
            id: String(created._id),
            externalDatasetConfig: difyConfig('kb-old', 'sk-rotated-secret')
          }
        }
      );
      expect(rotateRes.code).toBe(200);
    };

    const maskedRes = await Call<UpdateDatasetBody, Record<string, never>, string>(updateHandler, {
      auth: owner,
      body: {
        id: String(created._id),
        externalDatasetConfig: difyConfig('kb-new', ExternalDatasetSecretMaskedValue)
      }
    });
    expect(maskedRes.code).toBe(200);

    const stored = await injectRepo(DatasetRepoToken).findById({ id: created._id });
    expect(stored?.externalDatasetConfig?.remoteDatasetId).toBe('kb-new');
    const storedSecret = stored?.externalDatasetConfig?.secrets?.apiKey as { secret: string };
    expect(decryptSecret(storedSecret.secret)).toBe('sk-rotated-secret');

    // 验证审计日志既记录了凭据轮换也记录了目标切换，且不包含任何明文或密文（审计为 fire-and-forget 写入，轮询至 2 条落库）
    let audits: Awaited<ReturnType<typeof findTeamAuditDocs>> = [];
    for (let i = 0; i < 50; i++) {
      audits = await findTeamAuditDocs({
        teamId: String(owner.teamId),
        event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE
      });
      if (audits.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const changeItems = audits.map((doc) => doc.metadata?.changeItem);
    expect(changeItems).toContain(
      'account_team:dataset_config_item_externalDatasetConfig · credentials'
    );
    expect(changeItems).toContain(
      'account_team:dataset_config_item_externalDatasetConfig · remoteDatasetId'
    );
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain('sk-old-secret');
    expect(serializedAudits).not.toContain('sk-rotated-secret');
    expect(serializedAudits).not.toContain(storedSecret.secret);
  });

  it('rejects local model fields on external datasets', async () => {
    const { owner } = await getFakeUsers(1);
    const created = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'External Readonly',
      type: DatasetTypeEnum.externalDataset
    });

    for (const unsupportedPatch of unsupportedModels) {
      const res = await Call<Record<string, unknown>, Record<string, never>, string>(
        updateHandler,
        {
          auth: owner,
          body: { id: String(created._id), ...unsupportedPatch }
        }
      );
      expect(res.code).not.toBe(200);
      expect(res.error).toBe(CommonErrEnum.invalidParams);
    }
  });

  it('rejects model fields before moving or inheriting permissions, but allows a plain move', async () => {
    const { move, read, permissions, parentId, readerPermission } = await setupMove();
    const before = await permissions();
    for (const patch of unsupportedModels) {
      const res = await move(patch);
      expect(res.code).not.toBe(200);
      expect(res.error).toBe(CommonErrEnum.invalidParams);
      expect((await read())?.parentId).toBeNull();
      expect(await permissions()).toEqual(before);
    }
    expect((await move()).code).toBe(200);
    expect(String((await read())?.parentId)).toBe(parentId);
    expect(await permissions()).toContainEqual(readerPermission);
  });

  it('commits the move, ACL and target together only when masked credentials can be reused', async () => {
    mockDifyPlugin();
    const { move, read, permissions, parentId, readerPermission } = await setupMove(
      difyConfig('kb-old', { secret: encryptSecret('sk-combo-secret') })
    );
    const before = await permissions();
    expect(before).toHaveLength(1);

    const rejected = await move({
      externalDatasetConfig: difyConfig(
        'kb-new',
        ExternalDatasetSecretMaskedValue,
        'https://changed-dify.example.com'
      )
    });
    expect(rejected.code).not.toBe(200);
    const unchanged = await read();
    expect(unchanged?.parentId).toBeNull();
    expect(unchanged?.externalDatasetConfig?.secrets?.baseUrl).toBe('https://dify.example.com');
    expect(unchanged?.externalDatasetConfig?.remoteDatasetId).toBe('kb-old');
    expect(await permissions()).toEqual(before);

    const accepted = await move({
      externalDatasetConfig: difyConfig('kb-new', ExternalDatasetSecretMaskedValue)
    });
    expect(accepted.code).toBe(200);
    const updated = await read();
    expect(String(updated?.parentId)).toBe(parentId);
    expect(updated?.externalDatasetConfig?.remoteDatasetId).toBe('kb-new');
    const after = await permissions();
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(readerPermission);
  });

  it('still accepts the legacy vectorModel field on native datasets', async () => {
    const { owner } = await getFakeUsers(1);
    const nativeDataset = await createDatasetWithOwnerSnapshot({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      name: 'Native Dataset',
      type: DatasetTypeEnum.dataset
    });
    const nativeRes = await Call<Record<string, unknown>, Record<string, never>, string>(
      updateHandler,
      {
        auth: owner,
        body: {
          id: String(nativeDataset._id),
          vectorModel: 'text-embedding-v4'
        }
      }
    );
    expect(nativeRes.code).toBe(200);
    expect((await injectRepo(DatasetRepoToken).findById({ id: nativeDataset._id }))?.name).toBe(
      'Native Dataset'
    );
  });
});
