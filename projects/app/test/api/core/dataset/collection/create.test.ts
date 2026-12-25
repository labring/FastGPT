import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { describe, it, expect, afterEach, vi } from 'vitest';
import createHandler from '@/pages/api/core/dataset/collection/create';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  DatasetCollectionTypeEnum,
  DatasetCollectionSyncResultEnum
} from '@fastgpt/global/core/dataset/constants';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  createCollections,
  bulkInsertFolderCollections,
  createApiFileCollectionsBatch
} from '@fastgpt/service/core/dataset/collection/controller';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { getOrCreateChunkImagePrefixId } from '@fastgpt/service/core/dataset/collection/entity';
import { syncCollection } from '@fastgpt/service/core/dataset/collection/utils';
import * as datasetRead from '@fastgpt/service/core/dataset/read';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetSchema } from '@fastgpt/global/core/dataset/type';

import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getFakeUsers } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';

describe('create collection parent checks', () => {
  afterEach(() => vi.restoreAllMocks());
  const fixture = async () => {
    const { owner } = await getFakeUsers(1);
    const defaults = getModelTestDefaults();
    const dataset = DatasetSchema.parse(
      await injectRepo(DatasetRepoToken).create({
        data: {
          name: 'dataset',
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId),
          agentModelId: defaults.llm!.modelId,
          vectorModelId: defaults.embedding!.modelId
        }
      })
    );
    return {
      owner,
      dataset,
      scope: { teamId: owner.teamId, tmbId: owner.tmbId, datasetId: String(dataset._id) }
    };
  };

  it('imports and syncs external resources through 20 folder levels while manual creation keeps its configured limit', async () => {
    const { owner, dataset, scope } = await fixture();
    let parentId: string | null = null;
    for (let depth = 1; depth <= defaultSubtreeMaxDepth; depth++) {
      const _id = createEntityId();
      const result = await bulkInsertFolderCollections({
        ...scope,
        docs: [
          {
            _id,
            name: `external-${depth}`,
            type: DatasetCollectionTypeEnum.folder,
            apiFileId: `folder-${depth}`,
            parentId
          }
        ]
      });
      expect(result).toEqual({ successApiFileIds: [`folder-${depth}`], failedApiFileIds: [] });
      parentId = _id;
    }
    const files = [{ name: 'external-file', apiFileId: 'file-20', parentId: String(parentId) }];
    const createCollectionParams = { ...scope, type: DatasetCollectionTypeEnum.apiFile };
    const result = await createApiFileCollectionsBatch({
      dataset,
      files,
      createCollectionParams
    });
    expect(result.collectionIds).toHaveLength(1);

    const file = await injectRepo(DatasetCollectionRepoToken).findById({
      id: result.collectionIds[0]
    });
    expect(String(file?.parentId)).toBe(String(parentId));
    // 远端读取前的快照没有目录；此时首次写入图片也必须被后续同步重建继承。
    expect(file?.chunkImagePrefixId).toBeUndefined();
    await getOrCreateChunkImagePrefixId({ ...scope, collectionId: String(file!._id) });
    vi.spyOn(datasetRead, 'readDatasetSourceRawText').mockResolvedValue({
      title: 'synced-file',
      rawText: 'updated external body'
    });
    // 首次导入尚未落地（库中无 hashRawText），直接传仓储记录刷新解析时保留目录与图片前缀且不挂 clearBeforePromote
    expect(await syncCollection({ ...file!, dataset })).toBe(
      DatasetCollectionSyncResultEnum.success
    );
    const synced = (
      await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId: String(scope.teamId),
        datasetId: scope.datasetId
      })
    ).find((item) => item.apiFileId === 'file-20');
    expect(String(synced?.parentId)).toBe(String(parentId));
    expect(String(synced?._id)).toBe(String(file!._id));
    expect(synced?.chunkImagePrefixId).toBe(String(file!._id));
    const syncedWithTraining = await injectRepo(DatasetCollectionRepoToken).findById({
      id: String(synced!._id)
    });
    expect(syncedWithTraining?.training?.parse).toEqual({
      status: 'active',
      rawTextS3Key: expect.stringMatching(new RegExp(`^dataset/${scope.datasetId}/`)),
      pendingName: 'synced-file'
    });

    // 真实在库中完成落地（持久化 hashRawText）后再同步新正文，才按权威库状态挂上 clearBeforePromote
    const colRepo = injectRepo(DatasetCollectionRepoToken);
    await colRepo.claimTrainingRun({ collectionId: String(file!._id), runId: 'initial-land-run' });
    await colRepo.completeTrainingParse({
      collectionId: String(file!._id),
      runId: 'initial-land-run',
      update: { hashRawText: 'persisted-old-hash', rawTextLength: 10 }
    });
    const landedFile = await colRepo.findById({ id: String(file!._id) });
    expect(await syncCollection({ ...landedFile!, dataset })).toBe(
      DatasetCollectionSyncResultEnum.success
    );
    const replacedWithTraining = await colRepo.findById({ id: String(file!._id) });
    expect(replacedWithTraining?.training?.parse).toEqual({
      status: 'active',
      rawTextS3Key: expect.stringMatching(new RegExp(`^dataset/${scope.datasetId}/`)),
      pendingName: 'synced-file',
      clearBeforePromote: true
    });

    // 同父级混合批次也不能复用外部资源的深度校验结果，绕过普通创建限制。
    await expect(
      createCollections({
        collections: [
          {
            ...scope,
            name: 'mixed-external',
            parentId: String(parentId),
            type: DatasetCollectionTypeEnum.apiFile,
            apiFileId: 'mixed-api-file'
          },
          {
            ...scope,
            name: 'mixed-manual',
            parentId: String(parentId),
            type: DatasetCollectionTypeEnum.virtual
          }
        ]
      })
    ).rejects.toBe(CommonErrEnum.folderDepthLimit);
    expect(
      (
        await injectRepo(DatasetCollectionRepoToken).listByDataset({
          teamId: scope.teamId,
          datasetId: scope.datasetId
        })
      ).filter((item) => ['mixed-external', 'mixed-manual'].includes(item.name))
    ).toHaveLength(0);
    const manual = await Call(createHandler, {
      auth: owner,
      body: {
        ...scope,
        parentId: String(parentId),
        name: 'manual',
        type: DatasetCollectionTypeEnum.virtual,
        apiFileId: 'forged',
        maxDepth: 20
      }
    });
    expect(manual.error).toBe(CommonErrEnum.folderDepthLimit);

    const overflowId = createEntityId();
    const overflow = await bulkInsertFolderCollections({
      ...scope,
      docs: [
        {
          _id: overflowId,
          name: 'overflow',
          type: DatasetCollectionTypeEnum.folder,
          apiFileId: 'folder-21',
          parentId
        }
      ]
    });
    expect(overflow).toEqual({ successApiFileIds: [], failedApiFileIds: ['folder-21'] });
    // 物理存在性检查不过滤待删除行，也不限定团队或知识库，保留原未落库断言语义。
    expect(await injectRepo(DatasetCollectionRepoToken).existsById({ id: overflowId })).toBe(false);
    // 模拟已有的超深脏数据：不能在第 21 层继续补建外部正文。
    const [historical] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: scope.datasetId,
          name: 'historical-21',
          nameSortKey: buildDatasetCollectionNameSortKey('historical-21'),
          type: DatasetCollectionTypeEnum.folder,
          parentId: parentId ? String(parentId) : null
        }
      ]
    });
    await expect(
      createApiFileCollectionsBatch({
        dataset,
        files: [{ ...files[0], apiFileId: 'file-21', parentId: String(historical._id) }],
        createCollectionParams
      })
    ).rejects.toBe(CommonErrEnum.folderDepthLimit);
    expect(
      await injectRepo(DatasetCollectionRepoToken).findIdByApiFileId({
        teamId: scope.teamId,
        datasetId: scope.datasetId,
        apiFileId: 'file-21'
      })
    ).toBeNull();
  });

  it('enforces depth for generic and shared folder creation, and allows a leaf at the boundary', async () => {
    const { owner, scope } = await fixture();
    let parentId: string | null = null;
    for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth - 1; i++) {
      const name = `level-${i}`;
      const [folder] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(scope.teamId),
            tmbId: String(scope.tmbId),
            datasetId: scope.datasetId,
            name,
            nameSortKey: buildDatasetCollectionNameSortKey(name),
            type: DatasetCollectionTypeEnum.folder,
            parentId
          }
        ]
      });
      parentId = String(folder._id);
    }
    const last = await Call(createHandler, {
      auth: owner,
      body: {
        datasetId: scope.datasetId,
        name: 'last',
        type: DatasetCollectionTypeEnum.folder,
        parentId
      }
    });
    expect(last.code).toBe(200);
    expect(addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [
          {
            type: 'collectionFolder',
            id: String(last.data),
            name: 'last',
            datasetId: scope.datasetId,
            collectionType: DatasetCollectionTypeEnum.folder
          }
        ]
      })
    );
    const props = {
      ...scope,
      name: 'overflow',
      type: DatasetCollectionTypeEnum.folder,
      parentId: String(last.data)
    };
    const overflow = await Call(createHandler, { auth: owner, body: props });
    expect(overflow.error).toBe(CommonErrEnum.folderDepthLimit);
    await expect(createCollections({ collections: [props] })).rejects.toBe(
      CommonErrEnum.folderDepthLimit
    );
    expect(
      (
        await injectRepo(DatasetCollectionRepoToken).listByDataset({
          teamId: scope.teamId,
          datasetId: scope.datasetId
        })
      ).filter((item) => item.name === 'overflow')
    ).toHaveLength(0);
    const leaf = await Call(createHandler, {
      auth: owner,
      body: { ...props, name: 'leaf', type: DatasetCollectionTypeEnum.virtual }
    });
    expect(leaf.code).toBe(200);
    expect(addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [
          {
            type: 'collection',
            id: String(leaf.data),
            name: 'leaf',
            datasetId: scope.datasetId,
            collectionType: DatasetCollectionTypeEnum.virtual
          }
        ]
      })
    );
    const [historical] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: scope.datasetId,
          name: 'historical-deep-folder',
          nameSortKey: buildDatasetCollectionNameSortKey('historical-deep-folder'),
          type: DatasetCollectionTypeEnum.folder,
          parentId: String(last.data)
        }
      ]
    });
    const deepLeaf = await Call(createHandler, {
      auth: owner,
      body: {
        datasetId: scope.datasetId,
        name: 'invalid-deep-leaf',
        type: DatasetCollectionTypeEnum.virtual,
        parentId: String(historical._id)
      }
    });
    expect(deepLeaf.error).toBe(CommonErrEnum.folderDepthLimit);
    expect(
      (
        await injectRepo(DatasetCollectionRepoToken).listByDataset({
          teamId: scope.teamId,
          datasetId: scope.datasetId
        })
      ).filter((item) => item.name === 'invalid-deep-leaf')
    ).toHaveLength(0);
  });

  it.each(['type', 'dataset'] as const)(
    'rejects an invalid %s parent in shared persistence',
    async (mismatch) => {
      const { owner, scope } = await fixture();
      const parentDatasetId = mismatch === 'dataset' ? createEntityId() : scope.datasetId;
      const [parent] = await injectRepo(DatasetCollectionRepoToken).createMany({
        items: [
          {
            teamId: String(scope.teamId),
            tmbId: String(scope.tmbId),
            datasetId: parentDatasetId,
            name: 'parent',
            nameSortKey: buildDatasetCollectionNameSortKey('parent'),
            type:
              mismatch === 'type'
                ? DatasetCollectionTypeEnum.virtual
                : DatasetCollectionTypeEnum.folder
          }
        ]
      });
      const invalidId = createEntityId();
      const props = {
        ...scope,
        name: 'invalid',
        type: DatasetCollectionTypeEnum.virtual,
        parentId: String(parent._id)
      };
      const response = await Call(createHandler, { auth: owner, body: props });
      expect(response.code).not.toBe(200);
      await expect(createCollections({ collections: [{ ...props, _id: invalidId }] })).rejects.toBe(
        CommonErrEnum.invalidParams
      );
      expect(await injectRepo(DatasetCollectionRepoToken).existsById({ id: invalidId })).toBe(
        false
      );
      const datasetIdsToCheck = [...new Set([scope.datasetId, parentDatasetId])];
      for (const datasetId of datasetIdsToCheck) {
        expect(
          (
            await injectRepo(DatasetCollectionRepoToken).listByDataset({
              teamId: scope.teamId,
              datasetId
            })
          ).filter((item) => item.name === 'invalid')
        ).toHaveLength(0);
      }
    }
  );
});
