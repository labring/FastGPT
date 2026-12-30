import {
  getTeamModelImpactResources,
  getTeamModelImpactSummary,
  hasTeamModelImpact
} from '@/service/core/ai/model/references/impact';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { getTeamReferencedModelIds } from '@fastgpt/service/core/ai/model/references/orchestration';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { STTModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { mongo } from 'mongoose';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  APP_COLLECTION_NAME,
  getAppCollection,
  insertAppDoc,
  updateOneAppDoc
} from '@test/utils/appFixture';
import { createAppVersionDoc } from '@test/utils/appVersionFixture';
import { insertAIModelRawDoc } from '@test/utils/aiModelFixture';
import { addModelTestModel, getModelTestDefaults } from '@test/modelCache';
import { afterEach, expect, it, vi } from 'vitest';

const appRepoOverrides = vi.hoisted((): Partial<AppRepository> => ({}));
const appVersionRepoOverrides = vi.hoisted((): Partial<AppVersionRepository> => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withAppVersion = createDalRepoContainerMock({
    actual,
    tokenName: 'AppVersionRepository',
    overrides: appVersionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withAppVersion,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
});

const teamId = String(new Types.ObjectId());
const otherTeamId = String(new Types.ObjectId());
const tmbId = String(new Types.ObjectId());

afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  resetDalRepoOverrides(appVersionRepoOverrides);
  vi.restoreAllMocks();
});

it('deduplicates current app and dataset impact and counts soft-deleted sources as disabled', async () => {
  const { llm, embedding } = getModelTestDefaults();
  if (!llm || !embedding) throw new Error('Expected the model test fixtures');
  const deleteTime = new Date();
  const [deletedLlm, deletedEmbedding] = await Promise.all([
    insertAIModelRawDoc({ ...llm, model: 'deleted-llm', deleteTime }),
    insertAIModelRawDoc({ ...embedding, model: 'deleted-embedding', deleteTime })
  ]);
  const deletedLlmId = String(deletedLlm._id);
  const deletedEmbeddingId = String(deletedEmbedding._id);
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
    createAppVersionDoc({ appId, tmbId, versionName, resources });
  const publishedAt = new Date('2026-01-01T00:00:00Z');
  const createApp = async (
    appTeamId: string,
    deleteTime: Date | null = null,
    versionName = '线上版本'
  ) => {
    const app = await insertAppDoc({
      teamId: appTeamId,
      tmbId,
      name: '客服助手',
      avatar: 'app.svg',
      type: AppTypeEnum.workflow,
      deleteTime
    });
    const version = await createAppVersionDoc({
      appId: app._id,
      tmbId,
      versionName,
      time: publishedAt,
      nodes: [
        {
          nodeId: 'chat',
          name: 'Chat',
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [
            {
              key: NodeInputKeyEnum.aiModelId,
              label: 'Model',
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
              value: 'workflow-only'
            }
          ],
          outputs: []
        }
      ],
      resources: [
        { type: 'model', id: disabled.modelId },
        { type: 'model', id: disabled.modelId },
        { type: 'model', id: upcoming.modelId.toUpperCase() },
        { type: 'model', id: deletedLlmId },
        { type: 'model', id: 'missing' }
      ]
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { publishedVersionId: version._id } }
    });
    return app;
  };
  const app = await createApp(teamId);
  await getAppCollection().updateOne(
    { _id: new Types.ObjectId(String(app._id)) },
    { $unset: { deleteTime: '' } }
  );
  await makeVersion(String(app._id), [{ type: 'model', id: 'historical-only' }], '历史版本');
  await makeVersion(String(app._id), [{ type: 'model', id: 'draft-only' }], '草稿');
  await createApp(otherTeamId);
  await createApp(teamId, new Date());
  const draftOnly = await insertAppDoc({ teamId, tmbId, name: '未发布' });
  await makeVersion(String(draftOnly._id), [{ type: 'model', id: 'unpublished-only' }], '草稿');

  const datasetsCollection = connectionMongo.connection.collection('datasets');
  const dataset = await datasetsCollection.insertOne({
    teamId: new Types.ObjectId(teamId),
    tmbId: new Types.ObjectId(tmbId),
    type: DatasetTypeEnum.dataset,
    name: '产品知识库',
    avatar: 'dataset.svg',
    agentModelId: disabled.modelId,
    agentModel: upcoming.model,
    vlmModelId: new Types.ObjectId(upcoming.modelId),
    vectorModelId: deletedEmbeddingId
  });
  const datasetRepo = injectRepo(DatasetRepoToken);
  await Promise.all(
    [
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
    ].map((data) => datasetRepo.create({ data }))
  );

  const appRepo = injectRepo(AppRepoToken);
  const realIterateTeamPublishedVersionIds = appRepo.iterateTeamPublishedVersionIds.bind(appRepo);
  const iterateTeamPublishedVersionIdsSpy = vi.fn(
    (...args: Parameters<AppRepository['iterateTeamPublishedVersionIds']>) =>
      realIterateTeamPublishedVersionIds(...args)
  );
  appRepoOverrides.iterateTeamPublishedVersionIds = iterateTeamPublishedVersionIdsSpy;
  const appCollection = getAppCollection();
  const appCollectionFindSpy = vi.spyOn(
    connectionMongo.connection.collection(APP_COLLECTION_NAME),
    'find'
  );
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const realFindModelResourcesByIds = appVersionRepo.findModelResourcesByIds.bind(appVersionRepo);
  const realIterateModelResourcesByIds =
    appVersionRepo.iterateModelResourcesByIds.bind(appVersionRepo);
  const realFindByIdAndAppId = appVersionRepo.findByIdAndAppId.bind(appVersionRepo);
  const realFindWorkflowByIdAndAppId = appVersionRepo.findWorkflowByIdAndAppId.bind(appVersionRepo);
  const findModelResourcesSpy = vi.fn(
    (...args: Parameters<AppVersionRepository['findModelResourcesByIds']>) =>
      realFindModelResourcesByIds(...args)
  );
  const iterateModelResourcesSpy = vi.fn(
    (...args: Parameters<AppVersionRepository['iterateModelResourcesByIds']>) =>
      realIterateModelResourcesByIds(...args)
  );
  const findByIdAndAppIdSpy = vi.fn(
    (...args: Parameters<AppVersionRepository['findByIdAndAppId']>) => realFindByIdAndAppId(...args)
  );
  const findWorkflowByIdAndAppIdSpy = vi.fn(
    (...args: Parameters<AppVersionRepository['findWorkflowByIdAndAppId']>) =>
      realFindWorkflowByIdAndAppId(...args)
  );
  appVersionRepoOverrides.findModelResourcesByIds = findModelResourcesSpy;
  appVersionRepoOverrides.iterateModelResourcesByIds = iterateModelResourcesSpy;
  appVersionRepoOverrides.findByIdAndAppId = findByIdAndAppIdSpy;
  appVersionRepoOverrides.findWorkflowByIdAndAppId = findWorkflowByIdAndAppIdSpy;
  const deletedImpact = await getTeamModelImpactSummary({
    teamId,
    modelIds: [deletedLlmId, deletedEmbeddingId, 'missing']
  });
  expect(deletedImpact).toEqual({
    appCount: 1,
    datasetCount: 1,
    embeddingDatasetCount: 1,
    items: expect.arrayContaining([
      expect.objectContaining({
        modelId: deletedLlmId,
        status: 'disabled',
        appCount: 1,
        datasetCount: 0
      }),
      expect.objectContaining({
        modelId: deletedEmbeddingId,
        status: 'disabled',
        appCount: 0,
        datasetCount: 1
      })
    ])
  });
  expect(deletedImpact.items).toHaveLength(2);
  expect(iterateTeamPublishedVersionIdsSpy).toHaveBeenCalledWith({ teamId });
  expect(appCollectionFindSpy).toHaveBeenCalledWith(
    {},
    expect.objectContaining({
      projection: { _id: 0, publishedVersionId: 1 },
      hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 }
    })
  );
  const teamPrefix = { teamId: new Types.ObjectId(teamId), deleteTime: null };
  const plan = await appCollection
    .find(
      {},
      {
        projection: { _id: 0, publishedVersionId: 1 },
        hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 },
        min: { ...teamPrefix, publishedVersionId: new mongo.MinKey() },
        max: { ...teamPrefix, publishedVersionId: new mongo.MaxKey() }
      }
    )
    .explain('executionStats');
  expect(plan).toHaveProperty('executionStats.totalDocsExamined', 0);
  expect(findModelResourcesSpy).toHaveBeenCalledWith({
    ids: expect.any(Array),
    modelIds: [deletedLlmId, deletedEmbeddingId]
  });

  const datasetFind = vi.spyOn(datasetsCollection, 'find');
  findModelResourcesSpy.mockClear();
  const requested = await getTeamModelImpactSummary({
    teamId,
    modelIds: [
      upcoming.modelId,
      upcoming.modelId,
      disabled.modelId,
      llm.modelId,
      'missing',
      deletedEmbeddingId
    ]
  });
  expect(requested.items).toEqual([
    expect.objectContaining({
      modelId: upcoming.modelId,
      status: 'upcoming_deprecation',
      appCount: 1,
      datasetCount: 1
    }),
    expect.objectContaining({
      modelId: disabled.modelId,
      status: 'disabled',
      appCount: 1,
      datasetCount: 1
    }),
    expect.objectContaining({
      modelId: deletedEmbeddingId,
      status: 'disabled',
      appCount: 0,
      datasetCount: 1
    })
  ]);
  expect(requested.datasetCount).toBe(1);
  expect(requested.embeddingDatasetCount).toBe(1);
  expect(findModelResourcesSpy).toHaveBeenCalledWith({
    ids: expect.any(Array),
    modelIds: expect.any(Array)
  });
  expect(datasetFind).toHaveBeenCalledWith(
    expect.objectContaining({
      $or: expect.arrayContaining([
        { vectorModelId: { $in: expect.any(Array) } },
        { agentModelId: { $in: expect.any(Array) } },
        { vlmModelId: { $in: expect.any(Array) } },
        { audioModelId: { $in: expect.any(Array) } },
        { videoModelId: { $in: expect.any(Array) } }
      ])
    }),
    expect.objectContaining({
      projection: {
        _id: 1,
        agentModelId: 1,
        vlmModelId: 1,
        audioModelId: 1,
        videoModelId: 1,
        vectorModelId: 1
      }
    })
  );
  await expect(getTeamModelImpactSummary({ teamId, modelIds: ['missing'] })).resolves.toEqual({
    items: [],
    appCount: 0,
    datasetCount: 0,
    embeddingDatasetCount: 0
  });

  // exists 短路：命中知识库时立即返回，不再查询已发布应用版本；仅命中应用时返回 true；无命中返回 false。
  iterateTeamPublishedVersionIdsSpy.mockClear();
  findModelResourcesSpy.mockClear();
  iterateModelResourcesSpy.mockClear();
  await expect(hasTeamModelImpact({ teamId, modelIds: [deletedEmbeddingId] })).resolves.toEqual({
    exists: true
  });
  expect(iterateTeamPublishedVersionIdsSpy).not.toHaveBeenCalled();
  expect(findModelResourcesSpy).not.toHaveBeenCalled();
  expect(iterateModelResourcesSpy).not.toHaveBeenCalled();

  await expect(hasTeamModelImpact({ teamId, modelIds: [deletedLlmId] })).resolves.toEqual({
    exists: true
  });
  expect(iterateTeamPublishedVersionIdsSpy).toHaveBeenCalled();
  expect(iterateModelResourcesSpy).toHaveBeenCalled();

  await expect(hasTeamModelImpact({ teamId, modelIds: ['workflow-only'] })).resolves.toEqual({
    exists: false
  });
  expect(findByIdAndAppIdSpy).not.toHaveBeenCalled();
  expect(findWorkflowByIdAndAppIdSpy).not.toHaveBeenCalled();

  // 通知要汇总所有命中项，不能在命中首个知识库后漏掉仅在已发布应用中使用的模型。
  await expect(getTeamReferencedModelIds({ teamId, modelIds: [] })).resolves.toEqual([]);
  await expect(
    getTeamReferencedModelIds({
      teamId,
      modelIds: [
        deletedLlmId,
        upcoming.modelId.toUpperCase(),
        upcoming.modelId,
        deletedEmbeddingId,
        'draft-only',
        'historical-only',
        'unpublished-only',
        'folder-only',
        'other-team',
        'soft-deleted'
      ]
    })
  ).resolves.toEqual([deletedLlmId, upcoming.modelId, deletedEmbeddingId]);

  // 大批次只按团队遍历一次，在已有游标中求交集，避免将所有候选展开到每个知识库字段。
  datasetFind.mockClear();
  iterateModelResourcesSpy.mockClear();
  const otherIds = Array.from({ length: 999 }, () => String(new Types.ObjectId()));
  await expect(
    getTeamReferencedModelIds({
      teamId,
      modelIds: [deletedLlmId, ...otherIds, upcoming.modelId, deletedEmbeddingId, deletedLlmId]
    })
  ).resolves.toEqual([deletedLlmId, upcoming.modelId, deletedEmbeddingId]);
  expect(datasetFind).toHaveBeenCalledOnce();
  expect(datasetFind.mock.calls[0]?.[0]).not.toHaveProperty('$or');
  expect(iterateModelResourcesSpy).toHaveBeenCalledExactlyOnceWith({
    ids: expect.any(Array),
    modelIds: undefined
  });

  const secondApp = await createApp(teamId, null, '');
  const resourceQuery = { teamId, modelId: upcoming.modelId, pageSize: 1 };
  await expect(
    getTeamModelImpactResources({ ...resourceQuery, resourceType: 'app', offset: 0 })
  ).resolves.toEqual({
    total: 2,
    list: [
      { id: String(app._id), name: '客服助手', avatar: 'app.svg', publishedVersionName: '线上版本' }
    ]
  });
  await expect(
    getTeamModelImpactResources({ ...resourceQuery, resourceType: 'app', offset: 1 })
  ).resolves.toEqual({
    total: 2,
    list: [
      {
        id: String(secondApp._id),
        name: '客服助手',
        avatar: 'app.svg',
        publishedVersionName: formatTime2YMDHM(publishedAt)
      }
    ]
  });
  await expect(
    getTeamModelImpactResources({
      ...resourceQuery,
      modelId: deletedEmbeddingId,
      resourceType: 'dataset',
      offset: 0
    })
  ).resolves.toEqual({
    total: 1,
    list: [{ id: String(dataset.insertedId), name: '产品知识库', avatar: 'dataset.svg' }]
  });
});

it('counts a disabled language model independently and ignores STT references', async () => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  const scanTeamId = String(new Types.ObjectId());
  const disabledLlm = { ...llm, modelId: 'disabled-impact-llm', isActive: false };
  const disabledStt = STTModelDataSchema.parse({
    ...llm,
    modelId: 'disabled-impact-stt',
    isActive: false,
    type: ModelTypeEnum.stt,
    config: {}
  });
  addModelTestModel(disabledLlm);
  addModelTestModel(disabledStt);
  for (const modelId of [disabledLlm.modelId, disabledStt.modelId]) {
    const app = await insertAppDoc({ teamId: scanTeamId, tmbId, name: modelId });
    const version = await createAppVersionDoc({
      appId: app._id,
      tmbId,
      resources: [{ type: 'model', id: modelId }]
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { publishedVersionId: version._id } }
    });
  }

  const modelIds = [disabledLlm.modelId, disabledStt.modelId];
  await expect(getTeamModelImpactSummary({ teamId: scanTeamId, modelIds })).resolves.toMatchObject({
    appCount: 1,
    embeddingDatasetCount: 0,
    items: [expect.objectContaining({ modelId: disabledLlm.modelId, status: 'disabled' })]
  });
  await expect(
    hasTeamModelImpact({ teamId: scanTeamId, modelIds: [disabledStt.modelId] })
  ).resolves.toEqual({ exists: false });
});

it('reports a failed version lookup while scanning beyond the first pointer batch', async () => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  const scanTeamId = new Types.ObjectId();
  await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertMany(
    Array.from({ length: 1201 }, () => ({
      teamId: scanTeamId,
      deleteTime: null,
      publishedVersionId: new Types.ObjectId()
    }))
  );
  const lookupError = new Error('Published version query failed');
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const realIterateModelResourcesByIds =
    appVersionRepo.iterateModelResourcesByIds.bind(appVersionRepo);
  let iterateCalls = 0;
  appVersionRepoOverrides.iterateModelResourcesByIds = vi.fn((params) => {
    iterateCalls++;
    if (iterateCalls === 2) {
      throw lookupError;
    }
    return realIterateModelResourcesByIds(params);
  });

  await expect(
    hasTeamModelImpact({ teamId: String(scanTeamId), modelIds: [llm.modelId] })
  ).rejects.toBe(lookupError);
});

it('reports per-model multimodal capability requirements and slot dataset counts', async () => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  const mediaTeamId = String(new Types.ObjectId());
  const makeDisabledMediaModel = (
    name: string,
    caps: { vision?: boolean; audio?: boolean; video?: boolean }
  ) => {
    const model = {
      ...llm,
      modelId: String(new Types.ObjectId()),
      model: name,
      isActive: false,
      config: { ...llm.config, vision: false, audio: false, video: false, ...caps }
    };
    addModelTestModel(model);
    return model;
  };
  const disabledVlm = makeDisabledMediaModel('disabled-vlm-impact', { vision: true });
  const disabledAudio = makeDisabledMediaModel('disabled-audio-impact', { audio: true });
  const disabledVideo = makeDisabledMediaModel('disabled-video-impact', { video: true });

  await connectionMongo.connection.collection('datasets').insertOne({
    teamId: new Types.ObjectId(mediaTeamId),
    tmbId: new Types.ObjectId(tmbId),
    type: DatasetTypeEnum.dataset,
    name: '音视频知识库',
    avatar: 'dataset.svg',
    agentModelId: llm.modelId,
    vlmModelId: disabledVlm.modelId,
    audioModelId: disabledAudio.modelId,
    videoModelId: disabledVideo.modelId
  });

  const audioOnly = await getTeamModelImpactSummary({
    teamId: mediaTeamId,
    modelIds: [disabledAudio.modelId]
  });
  expect(audioOnly).toMatchObject({
    datasetCount: 1,
    audioDatasetCount: 1,
    items: [expect.objectContaining({ modelId: disabledAudio.modelId, requiresAudio: true })]
  });
  expect(audioOnly.items[0].requiresVideo).toBeUndefined();

  const vlmAndVideo = await getTeamModelImpactSummary({
    teamId: mediaTeamId,
    modelIds: [disabledVlm.modelId, disabledVideo.modelId]
  });
  expect(vlmAndVideo).toMatchObject({
    datasetCount: 1,
    vlmDatasetCount: 1,
    videoDatasetCount: 1,
    items: expect.arrayContaining([
      expect.objectContaining({ modelId: disabledVlm.modelId, requiresVision: true }),
      expect.objectContaining({ modelId: disabledVideo.modelId, requiresVideo: true })
    ])
  });
  expect(vlmAndVideo.audioDatasetCount).toBeUndefined();
});
