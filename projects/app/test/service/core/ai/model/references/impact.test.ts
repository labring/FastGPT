import {
  getTeamModelImpactSummary,
  hasTeamModelImpact
} from '@/service/core/ai/model/references/impact';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Types } from '@fastgpt/service/common/mongo';
import { findTeamPublishedVersionPointerKeys } from '@fastgpt/service/core/app/resourceLookup';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { afterEach, expect, it, vi } from 'vitest';

const teamId = String(new Types.ObjectId());
const otherTeamId = String(new Types.ObjectId());
const tmbId = String(new Types.ObjectId());

afterEach(() => vi.restoreAllMocks());

it('counts only current publications and active datasets, deduplicating each resource and across all invalid IDs', async () => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  const disabled = {
    ...llm,
    modelId: String(new Types.ObjectId()),
    model: 'disabled-name',
    isActive: false
  };
  const upcoming = {
    ...llm,
    modelId: String(new Types.ObjectId()),
    model: 'upcoming-name',
    isUpcomingDeprecation: true
  };
  addModelTestModel(disabled);
  addModelTestModel(upcoming);

  const makeVersion = async (appId: string, resources: AppResourcesType, versionName: string) =>
    MongoAppVersion.create({ appId, tmbId, versionName, resources });
  const createApp = async (appTeamId: string, deleteTime: Date | null = null) => {
    const app = await MongoApp.create({
      teamId: appTeamId,
      tmbId,
      name: '客服助手',
      avatar: 'app.svg',
      type: AppTypeEnum.workflow,
      deleteTime
    });
    const version = await makeVersion(
      String(app._id),
      [
        { type: 'model', id: disabled.modelId },
        { type: 'model', id: disabled.modelId },
        { type: 'model', id: upcoming.modelId.toUpperCase() },
        { type: 'model', id: 'deleted-llm' }
      ],
      '线上版本'
    );
    await MongoApp.updateOne({ _id: app._id }, { $set: { publishedVersionId: version._id } });
    return app;
  };
  const app = await createApp(teamId);
  await MongoApp.collection.updateOne(
    { _id: new Types.ObjectId(String(app._id)) },
    { $unset: { deleteTime: '' } }
  );
  await makeVersion(String(app._id), [{ type: 'model', id: 'historical-only' }], '历史版本');
  await makeVersion(String(app._id), [{ type: 'model', id: 'draft-only' }], '草稿');
  await createApp(otherTeamId);
  await createApp(teamId, new Date());
  const draftOnly = await MongoApp.create({ teamId, tmbId, name: '未发布' });
  await makeVersion(String(draftOnly._id), [{ type: 'model', id: 'unpublished-only' }], '草稿');

  await MongoDataset.collection.insertOne({
    teamId: new Types.ObjectId(teamId),
    tmbId: new Types.ObjectId(tmbId),
    type: DatasetTypeEnum.dataset,
    name: '产品知识库',
    avatar: 'dataset.svg',
    agentModelId: disabled.modelId,
    agentModel: upcoming.model,
    vlmModelId: new Types.ObjectId(upcoming.modelId),
    vectorModelId: 'deleted-embedding'
  });
  await MongoDataset.create([
    {
      teamId,
      tmbId,
      name: '仅旧模型名称',
      agentModel: disabled.model,
      vlmModel: upcoming.model,
      vectorModel: 'deleted-embedding'
    },
    { teamId, tmbId, type: DatasetTypeEnum.folder, name: '文件夹', agentModelId: 'folder-only' },
    { teamId, tmbId, name: '已删除', deleteTime: new Date(), agentModelId: 'soft-deleted' },
    { teamId: otherTeamId, tmbId, name: '其他团队', agentModelId: 'other-team' }
  ]);

  const appFind = vi.spyOn(MongoApp, 'find');
  const versionFind = vi.spyOn(MongoAppVersion, 'find');
  const invalid = await getTeamModelImpactSummary({ teamId });
  expect(invalid).toEqual({
    appCount: 1,
    datasetCount: 1,
    items: expect.arrayContaining([
      expect.objectContaining({
        modelId: disabled.modelId,
        status: 'invalid',
        appCount: 1,
        datasetCount: 1
      }),
      expect.objectContaining({
        modelId: 'deleted-llm',
        status: 'invalid',
        appCount: 1,
        datasetCount: 0
      }),
      expect.objectContaining({
        modelId: 'deleted-embedding',
        status: 'invalid',
        appCount: 0,
        datasetCount: 1
      })
    ])
  });
  expect(invalid.items).toHaveLength(3);
  expect(appFind).toHaveBeenCalledWith(
    {},
    { _id: 0, publishedVersionId: 1 },
    expect.objectContaining({ hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 } })
  );
  const plan = await findTeamPublishedVersionPointerKeys(teamId).explain('executionStats');
  expect(plan).toHaveProperty('executionStats.totalDocsExamined', 0);
  expect(versionFind).toHaveBeenCalledWith(expect.any(Object), { _id: 1, resources: 1 });

  const datasetFind = vi.spyOn(MongoDataset.collection, 'find');
  versionFind.mockClear();
  const requested = await getTeamModelImpactSummary({
    teamId,
    modelIds: [upcoming.modelId, upcoming.modelId, llm.modelId, 'missing', 'deleted-embedding']
  });
  expect(requested.items).toEqual([
    expect.objectContaining({
      modelId: upcoming.modelId,
      status: 'upcoming_deprecation',
      appCount: 1,
      datasetCount: 1
    }),
    expect.objectContaining({
      modelId: 'deleted-embedding',
      status: 'invalid',
      appCount: 0,
      datasetCount: 1
    })
  ]);
  expect(versionFind).toHaveBeenCalledWith(
    expect.objectContaining({
      resources: expect.objectContaining({ $elemMatch: expect.anything() })
    }),
    { _id: 1, resources: 1 }
  );
  expect(datasetFind).toHaveBeenCalledWith(
    expect.objectContaining({
      $or: [
        { agentModelId: { $in: expect.any(Array) } },
        { vlmModelId: { $in: expect.any(Array) } },
        { vectorModelId: { $in: expect.any(Array) } }
      ]
    }),
    expect.objectContaining({
      projection: { _id: 1, agentModelId: 1, vlmModelId: 1, vectorModelId: 1 }
    })
  );
  await expect(getTeamModelImpactSummary({ teamId, modelIds: ['missing'] })).resolves.toEqual({
    items: [],
    appCount: 0,
    datasetCount: 0
  });

  // exists 短路：命中知识库时立即返回，不再查询已发布应用版本；仅命中应用时返回 true；无命中返回 false。
  appFind.mockClear();
  versionFind.mockClear();
  await expect(hasTeamModelImpact({ teamId })).resolves.toEqual({ exists: true });
  expect(appFind).not.toHaveBeenCalled();
  expect(versionFind).not.toHaveBeenCalled();

  await expect(hasTeamModelImpact({ teamId, modelIds: ['deleted-llm'] })).resolves.toEqual({
    exists: true
  });
  expect(appFind).toHaveBeenCalled();
  expect(versionFind).toHaveBeenCalled();

  await expect(hasTeamModelImpact({ teamId, modelIds: ['missing'] })).resolves.toEqual({
    exists: false
  });
});

it('reports a failed version lookup while scanning beyond the first pointer batch', async () => {
  const scanTeamId = new Types.ObjectId();
  await MongoApp.collection.insertMany(
    Array.from({ length: 1201 }, () => ({
      teamId: scanTeamId,
      deleteTime: null,
      publishedVersionId: new Types.ObjectId()
    }))
  );
  const lookupError = new Error('Published version query failed');
  const find = MongoAppVersion.find.bind(MongoAppVersion);
  vi.spyOn(MongoAppVersion, 'find')
    .mockImplementationOnce(find)
    .mockImplementationOnce(() => {
      throw lookupError;
    });

  await expect(hasTeamModelImpact({ teamId: String(scanTeamId) })).rejects.toBe(lookupError);
});
