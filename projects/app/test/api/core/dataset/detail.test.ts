import {
  getModelTestMap,
  getModelTestDefaults,
  setModelTestMap,
  addModelTestModel
} from '@test/modelCache';
import { describe, expect, it } from 'vitest';
import handler from '@/pages/api/core/dataset/detail';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { insertActiveTestRawRow } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
import { insertDatasetDataDoc, updateOneDatasetDataDoc } from '@test/utils/datasetDataFixture';
import { Types } from '@fastgpt/service/common/mongo';
import { getUser } from '@test/datas/users';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { Call } from '@test/utils/request';
import type {
  GetDatasetDetailQuery,
  GetDatasetDetailResponse
} from '@fastgpt/global/openapi/core/dataset/api';

describe('GET /api/core/dataset/detail', () => {
  it.each(['unconfigured', 'deleted-legacy', 'deleted-id', 'disabled'])(
    'returns model IDs for selector state without exposing legacy fallback fields (%s)',
    async (state) => {
      const owner = await getUser(`dataset-model-display-${getNanoid(6)}`);
      const originalMap = getModelTestMap();
      const disabledModel = {
        ...getModelTestDefaults().llm!,
        modelId: '68ad85a7463006c963799a77',
        model: 'disabled-vision',
        isActive: false,
        config: { ...getModelTestDefaults().llm!.config, vision: true }
      };
      setModelTestMap(new Map(originalMap));
      addModelTestModel(disabledModel);
      const modelConfig = (() => {
        if (state === 'deleted-legacy') return { vlmModel: 'deleted-vision' };
        if (state === 'deleted-id')
          return { vlmModelId: '68ad85a7463006c963799a78', vlmModel: 'deleted-vision' };
        if (state === 'disabled')
          return { vlmModelId: disabledModel.modelId, vlmModel: disabledModel.model };
        return {};
      })();
      try {
        const dataset = await injectRepo(DatasetRepoToken).create({
          data: {
            teamId: String(owner.teamId),
            tmbId: String(owner.tmbId),
            name: 'Model display',
            type: DatasetTypeEnum.dataset,
            ...modelConfig
          }
        });
        const result = await Call<
          Record<string, never>,
          GetDatasetDetailQuery,
          GetDatasetDetailResponse
        >(handler, {
          auth: owner,
          query: { id: String(dataset._id) }
        });
        expect(result.code).toBe(200);
        expect(result.data).not.toHaveProperty('modelReferences');
        expect(result.data.vlmModelId).toBe(modelConfig.vlmModelId);
        if (state === 'disabled') {
          expect(result.data.vlmModel).toMatchObject({
            modelId: disabledModel.modelId,
            isActive: false
          });
        } else {
          expect(result.data.vlmModel).toBeUndefined();
        }
      } finally {
        setModelTestMap(originalMap);
      }
    }
  );

  it.each([true, false])(
    'returns details without createTime (legacy missing=%s)',
    async (missing) => {
      const owner = await getUser(`dataset-detail-${getNanoid(6)}`);
      const datasetId = await (async () => {
        if (!missing) {
          const dataset = await injectRepo(DatasetRepoToken).create({
            data: {
              teamId: String(owner.teamId),
              tmbId: String(owner.tmbId),
              name: 'Dataset detail',
              type: DatasetTypeEnum.dataset
            }
          });
          return dataset._id;
        }
        // 绕过新建默认值，模拟尚未补齐创建时间的旧版本记录。
        const rawId = createEntityId();
        await insertActiveTestRawRow({
          mongo: {
            collection: 'datasets',
            doc: {
              _id: new Types.ObjectId(rawId),
              parentId: null,
              teamId: new Types.ObjectId(owner.teamId),
              tmbId: new Types.ObjectId(owner.tmbId),
              name: 'Dataset detail',
              type: DatasetTypeEnum.dataset
            }
          },
          oceanbase: {
            table: 'datasets',
            row: {
              _id: rawId,
              parent_id: null,
              team_id: owner.teamId,
              tmb_id: owner.tmbId,
              name: 'Dataset detail',
              type: DatasetTypeEnum.dataset,
              create_time: null
            }
          }
        });
        expect(
          (await injectRepo(DatasetRepoToken).findById({ id: rawId, teamId: owner.teamId }))
            ?.createTime
        ).toBeUndefined();
        return rawId;
      })();

      const result = await Call<
        Record<string, never>,
        GetDatasetDetailQuery,
        GetDatasetDetailResponse
      >(handler, {
        auth: owner,
        query: { id: datasetId }
      });

      expect(result.code).toBe(200);
      expect(result.data).toMatchObject({ _id: datasetId, name: 'Dataset detail' });
      expect(result.data).toHaveProperty('permission');
      expect(result.data.hasTrainingTask).toBe(false);
      expect(result.data).not.toHaveProperty('createTime');
    }
  );

  it('returns task existence for ordinary failures and every rebuild status while preserving sync status', async () => {
    const owner = await getUser(`dataset-tasks-${getNanoid(6)}`);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        name: 'Task status',
        type: DatasetTypeEnum.dataset
      }
    });
    const scope = {
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      datasetId: dataset._id,
      collectionId: createEntityId()
    };
    const read = async () => {
      const result = await Call(handler, { auth: owner, query: { id: String(dataset._id) } });
      expect(result.code).toBe(200);
      expect(result.data.status).toBe('active');
      expect(result.data).not.toHaveProperty('rebuildingCount');
      expect(result.data).not.toHaveProperty('trainingCount');
      return result.data.hasTrainingTask;
    };
    expect(await read()).toBe(false);
    const [training] = await datasetQaTrainingService.createMany({
      items: [
        {
          teamId: String(scope.teamId),
          tmbId: String(scope.tmbId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          q: 'QA source',
          status: 'error',
          errorMsg: 'manual retry required'
        }
      ]
    });
    expect(await read()).toBe(true);
    await datasetQaTrainingService.deleteOne({ id: training._id });

    const data = await insertDatasetDataDoc({ ...scope, q: 'saved' });
    for (const stage of [
      DatasetDataIndexStageEnum.rebuildIndexPending,
      DatasetDataIndexStageEnum.rebuildIndexRunning,
      DatasetDataIndexStageEnum.rebuildSynonymPending,
      DatasetDataIndexStageEnum.rebuildSynonymRunning
    ]) {
      await updateOneDatasetDataDoc({ _id: data._id }, { $set: { indexStatus: stage } });
      expect(await read()).toBe(true);
    }
    await updateOneDatasetDataDoc({ _id: data._id }, { $unset: { indexStatus: '' } });
    expect(await read()).toBe(false);
  });
});
