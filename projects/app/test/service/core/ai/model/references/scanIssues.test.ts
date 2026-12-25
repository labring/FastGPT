import { findDatasetRawDoc, getDatasetRawCollection } from '@test/utils/datasetModelIssueFixture';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { modelIssuesUpdate } from '@fastgpt/dal/db/mongo/modelIssueUpdate';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { scanModelIssues } from '@/service/core/ai/model/references/scanIssues';
import { modelIssueScanMQService } from '@fastgpt/dal/redis/bullmq/services/modelIssueScan';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type {
  AIModelCatalogRepository,
  AIModelCatalogScope
} from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { recoverModelIssueScans } from '@fastgpt/service/core/ai/model/issueScan';
import * as modelIssue from '@fastgpt/service/core/ai/model/issue';
import { findAIModelDocById, getAIModelCollection } from '@test/utils/aiModelFixture';
import { updateModelStatus } from '@fastgpt/service/core/ai/model/service';
import * as appResources from '@fastgpt/service/core/app/resourceLookup';
import { findAppById, insertAppDoc, insertAppDocs, updateOneAppDoc } from '@test/utils/appFixture';
import {
  createAppVersionDoc,
  getAppVersionCollection,
  updateOneAppVersionDoc
} from '@test/utils/appVersionFixture';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.unmock('@fastgpt/service/support/user/audit/util');

const datasetRepoOverrides = vi.hoisted((): Partial<DatasetRepository> => ({}));
const catalogRepoOverrides = vi.hoisted((): Partial<AIModelCatalogRepository> => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withDataset = createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withDataset,
    tokenName: 'AIModelCatalogRepository',
    overrides: catalogRepoOverrides
  });
});

const readModelCatalogRevision = (scope: AIModelCatalogScope) =>
  injectRepo(AIModelCatalogRepoToken).readRevision({ scope });
const readPendingModelIssueScans = (scope: AIModelCatalogScope) =>
  injectRepo(AIModelCatalogRepoToken).listPendingIssueScans(scope);

const newId = () => new Types.ObjectId().toString();
const owner = () => ({ teamId: newId(), tmbId: newId() });

const createModel = async ({
  name = newId(),
  type = ModelTypeEnum.llm,
  teamId,
  isActive = true,
  deleteTime
}: {
  name?: string;
  type?: ModelTypeEnum;
  teamId?: string;
  isActive?: boolean;
  deleteTime?: Date;
} = {}) => {
  // 模拟模型事务的 majority 写确认，让扫描可以读到夹具的终态。
  return mongoSessionRun(
    async (session) => {
      const { insertedId } = await getAIModelCollection().insertOne(
        {
          _id: new Types.ObjectId(),
          model: name,
          name,
          type,
          provider: 'test',
          config: {},
          isActive,
          deleteTime,
          ...(teamId
            ? {
                scope: ModelScopeEnum.team,
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId()
              }
            : { scope: ModelScopeEnum.system })
        },
        { session }
      );
      return String(insertedId);
    },
    { writeConcern: { w: 'majority' } }
  );
};

const createPublishedApp = async (
  actor: ReturnType<typeof owner>,
  modelIds: string[],
  modelIssues?: AppModelIssue[],
  type = AppTypeEnum.workflow
) => {
  const app = await insertAppDoc({ ...actor, name: 'Published app', type, modelIssues });
  const version = await createAppVersionDoc({
    appId: app._id,
    tmbId: actor.tmbId,
    isPublish: true,
    resources: modelIds.map((id) => ({ type: 'model', id }))
  });
  await updateOneAppDoc({ filter: { _id: app._id }, update: { publishedVersionId: version._id } });
  return { appId: String(app._id), versionId: String(version._id) };
};

const assertActive = () => {};

afterEach(() => {
  resetDalRepoOverrides(catalogRepoOverrides);
  resetDalRepoOverrides(datasetRepoOverrides);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('model issue scan with MongoDB', () => {
  it('continues after a delivery failure and stops the next round when the recovery lease expires', async () => {
    const scopes = [newId(), newId()].map(
      (teamId) => ({ scope: ModelScopeEnum.team, teamId }) as const
    );
    const models = await Promise.all(scopes.map(({ teamId }) => createModel({ teamId })));
    const deliveryError = new Error('Redis unavailable');
    const deliver = vi.spyOn(modelIssueScanMQService, 'deliverPending');
    for (const [index, scope] of scopes.entries()) {
      deliver.mockRejectedValueOnce(deliveryError);
      await updateModelStatus({
        teamId: scope.teamId,
        allTeamMembers: true,
        modelIds: [models[index]],
        isActive: false
      });
    }

    deliver.mockClear().mockRejectedValueOnce(deliveryError);
    await recoverModelIssueScans(assertActive);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls.map(([scope]) => scope)).toEqual(expect.arrayContaining(scopes));
    for (const scope of scopes) {
      await expect(readPendingModelIssueScans(scope)).resolves.toMatchObject([
        { revision: 1, createdAt: expect.any(Number), dueAt: expect.any(Number) }
      ]);
    }
    await expect(
      recoverModelIssueScans(() => {
        throw new Error('Lease lost');
      })
    ).rejects.toThrow('Lease lost');
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('redelivers only the affected scope when Mongo commits but the outcome is unknown', async () => {
    const teamId = newId();
    const modelId = await createModel({ teamId });
    const scope = { scope: ModelScopeEnum.team, teamId } as const;
    const client = connectionMongo.connection.getClient();
    const startSession = client.startSession.bind(client);
    const uncertainCommit = Object.assign(new Error('Commit response lost'), {
      errorLabels: ['UnknownTransactionCommitResult']
    });
    vi.spyOn(client, 'startSession').mockImplementationOnce((options) => {
      const session = startSession(options);
      const withTransaction = session.withTransaction.bind(session);
      vi.spyOn(session, 'withTransaction').mockImplementationOnce(async (callback, options) => {
        await withTransaction(callback, options);
        throw uncertainCommit;
      });
      return session;
    });

    const deliver = vi.spyOn(modelIssueScanMQService, 'deliverPending');
    const iterateScopes = injectRepo(AIModelCatalogRepoToken).iterateScopesWithPendingIssueScans;
    const findCatalogs = vi.fn(iterateScopes);
    catalogRepoOverrides.iterateScopesWithPendingIssueScans = findCatalogs;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expect(
      updateModelStatus({ teamId, allTeamMembers: true, modelIds: [modelId], isActive: false })
    ).rejects.toMatchObject({ code: 'DB_TRANSACTION_OUTCOME_UNKNOWN', cause: uncertainCommit });
    expect(deliver).not.toHaveBeenCalled();
    await expect(findAIModelDocById(modelId)).resolves.toMatchObject({ isActive: false });
    await expect(readModelCatalogRevision(scope)).resolves.toBe(1);
    await expect(readPendingModelIssueScans(scope)).resolves.toMatchObject([{ revision: 1 }]);

    const enqueue = vi.spyOn(modelIssueScanMQService.getQueue(), 'add');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalledExactlyOnceWith(scope, expect.any(Object));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
    await expect(readPendingModelIssueScans(scope)).resolves.toMatchObject([{ revision: 1 }]);
    expect(findCatalogs).not.toHaveBeenCalled();
  });

  it('audits only changed team models and recovers their scan after enqueue fails', async () => {
    const actor = owner();
    const [modelId, secondModelId, unchangedModelId] = await Promise.all([
      createModel({ teamId: actor.teamId, name: 'First model' }),
      createModel({ teamId: actor.teamId, name: 'Second model' }),
      createModel({ teamId: actor.teamId, isActive: false })
    ]);
    const { appId } = await createPublishedApp(actor, [modelId]);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { ...actor, agentModelId: modelId, name: 'Dataset' }
    });
    const scope = { scope: ModelScopeEnum.team, teamId: actor.teamId } as const;
    const enqueue = vi
      .spyOn(modelIssueScanMQService.getQueue(), 'add')
      .mockRejectedValueOnce(new Error('Redis unavailable'));
    const update = {
      teamId: actor.teamId,
      allTeamMembers: true as const,
      modelIds: [modelId, secondModelId, unchangedModelId],
      isActive: false,
      audit: { ...actor, userId: newId() }
    };
    const auditFilter = { ...actor, event: AuditEventEnum.UPDATE_MODEL_STATUS };

    await updateModelStatus(update);
    expect(enqueue).toHaveBeenCalledOnce();
    await expect(readModelCatalogRevision(scope)).resolves.toBe(1);
    const pending = await readPendingModelIssueScans(scope);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.revision).toBe(1);
    expect(pending[0]?.changes.map((change) => change.modelId).sort()).toEqual(
      [modelId, secondModelId].sort()
    );
    expect(pending[0]?.changes.every((change) => change.nextStatus === 'disabled')).toBe(true);
    const audits = await findTeamAuditDocs(auditFilter);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ isActive: 'false', count: '2' });
    expect(audits[0]?.resources).toHaveLength(2);
    expect(audits[0]?.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: modelId, name: 'First model' }),
        expect.objectContaining({ id: secondModelId, name: 'Second model' })
      ])
    );
    await expect(findAIModelDocById(modelId)).resolves.toMatchObject({ isActive: false });
    await expect(findAppById(appId)).resolves.not.toHaveProperty('modelIssues');

    await recoverModelIssueScans(assertActive);
    await expect(readPendingModelIssueScans(scope)).resolves.toEqual(pending);
    const delta = enqueue.mock.calls[1]?.[1].delta;
    if (!delta) throw new Error('Expected the retry to enqueue a model scan');
    await scanModelIssues({ ...scope, changes: delta.changes }, assertActive);

    await expect(findAIModelDocById(modelId)).resolves.toMatchObject({ isActive: false });
    await expect(findAppById(appId)).resolves.toMatchObject({
      modelIssues: [{ modelId, status: 'disabled' }]
    });
    await expect(findDatasetRawDoc(dataset._id)).resolves.toMatchObject({
      modelIssues: [{ modelId, status: 'disabled', slot: 'agent' }]
    });
    await expect(readModelCatalogRevision(scope)).resolves.toBe(1);
    await updateModelStatus(update);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await expect(findTeamAuditDocs(auditFilter)).resolves.toHaveLength(1);
  });

  it.each([true, false])(
    'reconciles issues saved during a reversal (initially active: %s)',
    async (initiallyActive) => {
      const actor = owner();
      const modelId = await createModel({ isActive: !initiallyActive });
      const { appId } = await createPublishedApp(actor, [modelId]);
      const slots = { agentModelId: modelId };
      const lookup = {
        byId: new Map([[modelId, { type: ModelTypeEnum.llm, isActive: !initiallyActive }]])
      };
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: { ...actor, ...slots, name: 'Dataset' }
      });

      await updateOneAppDoc({
        filter: { _id: appId },
        update: modelIssuesUpdate(
          {},
          modelIssue.computeAppModelIssues({ modelIds: [modelId], lookup })
        )
      });
      await getDatasetRawCollection().updateOne(
        { _id: new Types.ObjectId(dataset._id) },
        modelIssuesUpdate(
          { updateTime: new Date() },
          modelIssue.computeDatasetModelIssues(slots, lookup)
        )
      );
      await getAIModelCollection().updateOne(
        { _id: new Types.ObjectId(modelId) },
        { $set: { isActive: initiallyActive } },
        { writeConcern: { w: 'majority' } }
      );

      await scanModelIssues(
        {
          scope: 'system',
          changes: {
            [modelId]: {
              initialStatus: initiallyActive ? 'active' : 'disabled',
              modelScope: 'system',
              wasActive: true
            }
          }
        },
        assertActive
      );

      const storedApp = await findAppById(appId);
      const storedDataset = await findDatasetRawDoc(dataset._id);
      if (initiallyActive) {
        expect(storedApp).not.toHaveProperty('modelIssues');
        expect(storedDataset).not.toHaveProperty('modelIssues');
      } else {
        expect(storedApp?.modelIssues).toEqual([{ modelId, status: 'disabled' }]);
        expect(storedDataset?.modelIssues).toEqual([
          { modelId, status: 'disabled', slot: 'agent' }
        ]);
      }
    }
  );

  it('removes restored issues and upgrades soft-deleted issues without reading app_versions', async () => {
    const actor = owner();
    const restored = await createModel();
    const deleted = await createModel({ isActive: false, deleteTime: new Date() });
    const other = newId();
    const target = await createPublishedApp(
      actor,
      [restored, deleted, other],
      [
        { modelId: restored, status: 'disabled' },
        { modelId: deleted, status: 'upcoming_deprecation' },
        { modelId: other, status: 'disabled' }
      ]
    );
    const restoredOnly = await createPublishedApp(
      actor,
      [restored],
      [{ modelId: restored, status: 'disabled' }]
    );
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        ...actor,
        name: 'Dataset',
        agentModelId: deleted,
        vlmModelId: restored,
        modelIssues: [
          { modelId: deleted, status: 'upcoming_deprecation', slot: 'agent' },
          { modelId: restored, status: 'disabled', slot: 'vlm' }
        ]
      }
    });
    const versions = vi.spyOn(appResources, 'findPublishedVersionModelResources');
    const teamOverrides = vi.spyOn(modelIssue, 'findTeamDisabledSystemModels');

    await scanModelIssues(
      {
        scope: 'system',
        changes: {
          [restored]: { initialStatus: 'disabled', modelScope: 'system' },
          [deleted]: { initialStatus: 'upcoming_deprecation', modelScope: 'system' }
        }
      },
      assertActive
    );

    expect(versions).not.toHaveBeenCalled();
    expect(teamOverrides).not.toHaveBeenCalled();
    expect((await findAppById(target.appId))?.modelIssues).toEqual([
      { modelId: other, status: 'disabled' },
      { modelId: deleted, status: 'invalid', modelType: ModelTypeEnum.llm }
    ]);
    expect(await findAppById(restoredOnly.appId)).not.toHaveProperty('modelIssues');
    expect((await findDatasetRawDoc(dataset._id))?.modelIssues).toEqual([
      { modelId: deleted, status: 'invalid', slot: 'agent' }
    ]);
  });

  it('adds only matched published resources and preserves both scopes on concurrent writes', async () => {
    const actor = owner();
    const systemModel = await createModel({ isActive: false, deleteTime: new Date() });
    const teamModel = await createModel({ isActive: false, teamId: actor.teamId });
    const embedding = await createModel({
      type: ModelTypeEnum.embedding,
      isActive: false,
      deleteTime: new Date()
    });
    const unaffected = newId();
    const app = await createPublishedApp(
      actor,
      [systemModel.toUpperCase(), teamModel, embedding],
      [{ modelId: unaffected, status: 'disabled' }],
      AppTypeEnum.workflowTool
    );
    await updateOneAppDoc({
      filter: { _id: app.appId },
      update: { updateTime: '2026-01-01T00:00:00.000Z' }
    });
    const otherTeamApp = await createPublishedApp(owner(), [teamModel]);
    const appWithoutPublishedModel = await createPublishedApp(actor, []);
    await createAppVersionDoc({
      appId: appWithoutPublishedModel.appId,
      tmbId: actor.tmbId,
      isPublish: false,
      resources: [{ type: 'model', id: systemModel }]
    });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        ...actor,
        name: 'Dataset',
        agentModelId: systemModel,
        vlmModelId: teamModel,
        vectorModelId: embedding
      }
    });
    // 部分历史槽位保存的是 BSON ObjectId，读写 CAS 必须保留原类型。
    await getDatasetRawCollection().updateOne(
      { _id: new Types.ObjectId(dataset._id) },
      { $set: { agentModelId: new Types.ObjectId(systemModel) } }
    );

    await Promise.all([
      scanModelIssues(
        {
          scope: 'system',
          changes: {
            [systemModel]: { initialStatus: 'active', modelScope: 'system' },
            [embedding]: { initialStatus: 'active', modelScope: 'system' }
          }
        },
        assertActive
      ),
      scanModelIssues(
        {
          scope: 'team',
          teamId: actor.teamId,
          changes: { [teamModel]: { initialStatus: 'active', modelScope: 'team' } }
        },
        assertActive
      )
    ]);

    const issues = (await findAppById(app.appId))?.modelIssues;
    expect(issues).toHaveLength(3);
    expect(issues).toEqual(
      expect.arrayContaining([
        { modelId: unaffected, status: 'disabled' },
        { modelId: systemModel, status: 'invalid', modelType: ModelTypeEnum.llm },
        { modelId: teamModel, status: 'disabled' }
      ])
    );
    expect(await findAppById(otherTeamApp.appId)).not.toHaveProperty('modelIssues');
    expect(await findAppById(appWithoutPublishedModel.appId)).not.toHaveProperty('modelIssues');
    const datasetIssues = (await findDatasetRawDoc(dataset._id))?.modelIssues;
    expect(datasetIssues).toHaveLength(3);
    expect(datasetIssues).toEqual(
      expect.arrayContaining([
        { modelId: systemModel, status: 'invalid', slot: 'agent' },
        { modelId: teamModel, status: 'disabled', slot: 'vlm' },
        { modelId: embedding, status: 'invalid', slot: 'embedding' }
      ])
    );
  });

  it('scans later app pages and datasets when published apps have invalid team ownership', async () => {
    const modelId = await createModel({ isActive: false });
    const actor = owner();
    const unownedApp = await createPublishedApp(actor, [newId()]);
    const arrayTeamApp = await createPublishedApp(actor, [modelId]);
    await updateOneAppDoc({
      filter: { _id: unownedApp.appId },
      update: { $unset: { teamId: '' } }
    });
    await updateOneAppDoc({
      filter: { _id: arrayTeamApp.appId },
      update: { teamId: [actor.teamId] }
    });

    // 在待标记应用前填满一页。若查询后才过滤坏记录，Worker 会把缩短的首屏当作末页。
    const fillerApps = Array.from({ length: 500 }, () => ({
      ...actor,
      _id: new Types.ObjectId(),
      type: AppTypeEnum.workflow,
      publishedVersionId: new Types.ObjectId()
    }));
    await insertAppDocs(fillerApps);
    await getAppVersionCollection().insertMany(
      fillerApps.map(({ _id, publishedVersionId }) => ({
        _id: publishedVersionId,
        appId: _id,
        tmbId: new Types.ObjectId(actor.tmbId),
        isPublish: true,
        nodes: [],
        edges: [],
        resources: []
      }))
    );
    const nextPageApp = await createPublishedApp(owner(), [modelId]);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { ...actor, name: 'Dataset after app scan', agentModelId: modelId }
    });

    await scanModelIssues(
      {
        scope: 'system',
        changes: { [modelId]: { initialStatus: 'active', modelScope: 'system' } }
      },
      assertActive
    );

    const issue = { modelId, status: 'disabled' };
    expect((await findAppById(nextPageApp.appId))?.modelIssues).toEqual([issue]);
    expect((await findDatasetRawDoc(dataset._id))?.modelIssues).toEqual([
      { ...issue, slot: 'agent' }
    ]);
    expect(await findAppById(unownedApp.appId)).not.toHaveProperty('modelIssues');
    expect(await findAppById(arrayTeamApp.appId)).not.toHaveProperty('modelIssues');
  });

  it('scans past a full page containing a dataset without teamId', async () => {
    const modelId = await createModel({ isActive: false });
    const teamId = new Types.ObjectId();
    const tmbId = new Types.ObjectId();
    const datasetFields = {
      name: 'Dataset',
      tmbId,
      type: DatasetTypeEnum.dataset,
      agentModelId: modelId
    };
    const unownedId = new Types.ObjectId();
    const datasetIds = Array.from({ length: 500 }, () => new Types.ObjectId());
    const datasets = getDatasetRawCollection();
    await datasets.insertMany([
      { ...datasetFields, _id: unownedId },
      ...datasetIds.map((_id) => ({ ...datasetFields, _id, teamId }))
    ]);

    await scanModelIssues(
      {
        scope: 'system',
        changes: { [modelId]: { initialStatus: 'active', modelScope: 'system' } }
      },
      assertActive
    );

    const issue = { modelId, status: 'disabled', slot: 'agent' };
    expect(
      await datasets.countDocuments({
        _id: { $in: datasetIds },
        modelIssues: { $elemMatch: issue }
      })
    ).toBe(datasetIds.length);
    expect(await findDatasetRawDoc(unownedId)).not.toHaveProperty('modelIssues');
  });

  it('uses publication and three-slot CAS, and rechecks a same-pointer App update', async () => {
    const actor = owner();
    const modelId = await createModel({ isActive: false });
    const republished = await createPublishedApp(actor, [modelId]);
    const changedInPlace = await createPublishedApp(actor, [modelId]);
    const renamed = await createPublishedApp(actor, [modelId]);
    const newVersion = await createAppVersionDoc({
      appId: republished.appId,
      tmbId: actor.tmbId,
      isPublish: true,
      resources: []
    });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        ...actor,
        name: 'Dataset',
        agentModelId: modelId,
        vectorModelId: newId()
      }
    });

    const loadVersions = appResources.findPublishedVersionModelResources;
    vi.spyOn(appResources, 'findPublishedVersionModelResources').mockImplementationOnce(
      async (args) => {
        const oldResources = await loadVersions(args);
        const later = new Date(Date.now() + 1000);
        await Promise.all([
          updateOneAppDoc({
            filter: { _id: republished.appId },
            update: { $set: { publishedVersionId: newVersion._id, updateTime: later } }
          }),
          updateOneAppVersionDoc({ _id: changedInPlace.versionId }, { $set: { resources: [] } }),
          updateOneAppDoc({ filter: { _id: changedInPlace.appId }, update: { updateTime: later } }),
          updateOneAppDoc({
            filter: { _id: renamed.appId },
            update: { name: 'Renamed', updateTime: later }
          })
        ]);
        return oldResources;
      }
    );
    const nextVectorModel = newId();
    const newestIssue = { modelId: nextVectorModel, status: 'invalid', slot: 'embedding' };
    const updateDataset = injectRepo(DatasetRepoToken).updateModelIssuesIfCurrent;
    datasetRepoOverrides.updateModelIssuesIfCurrent = vi
      .fn(updateDataset)
      .mockImplementationOnce(async (args) => {
        await getDatasetRawCollection().updateOne(
          { _id: new Types.ObjectId(dataset._id) },
          { $set: { vectorModelId: nextVectorModel, modelIssues: [newestIssue] } }
        );
        await updateDataset(args);
      });

    await scanModelIssues(
      {
        scope: 'system',
        changes: { [modelId]: { initialStatus: 'active', modelScope: 'system' } }
      },
      assertActive
    );

    expect(await findAppById(republished.appId)).not.toHaveProperty('modelIssues');
    expect(await findAppById(changedInPlace.appId)).not.toHaveProperty('modelIssues');
    expect((await findAppById(renamed.appId))?.modelIssues).toEqual([
      { modelId, status: 'disabled' }
    ]);
    expect((await findDatasetRawDoc(dataset._id))?.modelIssues).toEqual([newestIssue]);
  });

  it('rejects stale dataset modelIssues write when audioModelId or videoModelId changes concurrently during scan', async () => {
    const actor = owner();
    const disabledAudioId = await createModel({ isActive: false });
    const replacementAudioId = await createModel({ isActive: true });
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        ...actor,
        name: 'Media CAS Dataset',
        agentModelId: newId(),
        vectorModelId: newId(),
        audioModelId: disabledAudioId
      }
    });

    const updateDataset = injectRepo(DatasetRepoToken).updateModelIssuesIfCurrent;
    datasetRepoOverrides.updateModelIssuesIfCurrent = vi
      .fn(updateDataset)
      .mockImplementationOnce(async (args) => {
        // 模拟扫描读取后、写回前用户已更换或清空音频理解模型，旧扫描结果不得覆盖回库。
        await getDatasetRawCollection().updateOne(
          { _id: new Types.ObjectId(dataset._id) },
          { $set: { audioModelId: replacementAudioId }, $unset: { modelIssues: '' } }
        );
        await updateDataset(args);
      });

    await scanModelIssues(
      {
        scope: 'system',
        changes: { [disabledAudioId]: { initialStatus: 'active', modelScope: 'system' } }
      },
      assertActive
    );

    const stored = await findDatasetRawDoc(dataset._id);
    expect(stored?.audioModelId).toBe(replacementAudioId);
    expect(stored?.modelIssues).toBeUndefined();
  });
});
