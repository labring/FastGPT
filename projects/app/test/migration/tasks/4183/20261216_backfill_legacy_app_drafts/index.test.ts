import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  SystemMigrationStatusEnum,
  systemMigrationStateCollectionName
} from '@fastgpt/global/migration/constants';
import {
  SystemMigrationProgressInputSchema,
  type SystemMigrationFailedRecord,
  type SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { getUser } from '@test/datas/users';
import { getEarliestMigrationStateCreatedAt } from '@/migration/entity';
import type { SystemMigrationContext } from '@/migration/registry';
import { backfillLegacyAppDrafts } from '@/migration/tasks/4183/20261216_backfill_legacy_app_drafts';
import { buildRecoveredDraftVersionId } from '@/migration/tasks/4183/20261216_backfill_legacy_app_drafts/mongo/legacyAppDraft';
import { backfillLegacyAppDraftBatch } from '@/migration/tasks/4183/20261216_backfill_legacy_app_drafts/service';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const T_BEFORE_PUBLISHED = new Date('2026-08-01T00:00:00.000Z');
const T_BEFORE_DRAFT = new Date('2026-08-15T12:00:00.000Z');
const T_UPGRADE = new Date('2026-09-20T00:00:00.000Z');
const T_AFTER_UPGRADE = new Date('2026-09-25T00:00:00.000Z');

const V4170_IDS = [
  '20260907_cleanup_team_member_roles',
  '20260903_migrate_legacy_system_models',
  '20260903_backfill_model_permissions',
  '20260903_backfill_dataset_model_references',
  '20260903_backfill_evaluation_model_references',
  '20260903_backfill_app_model_references',
  '20260903_backfill_resource_create_time',
  '20260905_backfill_bill_metadata',
  '20260905_backfill_resource_owner_acl',
  '20260908_cleanup_legacy_invited_members'
] as const;

const createContext = (
  initialCheckpoint?: Record<string, unknown>,
  initialFailures: SystemMigrationFailedRecord[] = []
) => {
  let checkpoint = initialCheckpoint;
  let failures = structuredClone(initialFailures);
  const context = {
    migrationId: '20261216_backfill_legacy_app_drafts',
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint ? schema.parse(structuredClone(checkpoint)) : undefined,
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    getFailedRecords: async () => structuredClone(failures),
    reportFailedRecords: vi.fn(async (value: SystemMigrationFailedRecord[]) => {
      failures = structuredClone(value);
    }),
    assertActive: vi.fn(async () => undefined),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
    }),
    fail: vi.fn(async (input: SystemMigrationFailureInput): Promise<never> => {
      failures = structuredClone(input.failedRecords ?? failures);
      throw new Error(input.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;

  return { context, failures: () => failures, checkpoint: () => checkpoint };
};

const runMigration = (context: SystemMigrationContext) =>
  backfillLegacyAppDrafts(context, getEarliestMigrationStateCreatedAt);

const startNode = (name = 'Workflow Start') => ({
  nodeId: 'start-node',
  name,
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  inputs: [],
  outputs: []
});

const chatModelNode = (model: string, name = 'AI Chat') => ({
  nodeId: 'chat-node',
  name,
  flowNodeType: FlowNodeTypeEnum.chatNode,
  inputs: [
    {
      key: NodeInputKeyEnum.aiModel,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
      label: 'AI Model',
      valueType: WorkflowIOValueTypeEnum.string,
      value: model
    }
  ],
  outputs: []
});

const datasetNode = (datasetIds: string[]) => ({
  nodeId: 'dataset-node',
  name: 'Dataset Search',
  flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
  inputs: [
    {
      key: NodeInputKeyEnum.datasetSelectList,
      renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
      label: 'Datasets',
      valueType: WorkflowIOValueTypeEnum.selectDataset,
      value: datasetIds.map((datasetId) => ({ datasetId }))
    }
  ],
  outputs: []
});

const seedMigrationState = async (id: string, createdAt: Date | string | null) => {
  await connectionMongo.connection.db
    ?.collection<{
      _id: string;
      status: SystemMigrationStatusEnum;
      createdAt: Date | string | null;
      updatedAt: Date;
    }>(systemMigrationStateCollectionName)
    .insertOne({
      _id: id,
      status: SystemMigrationStatusEnum.succeeded,
      createdAt,
      updatedAt: createdAt instanceof Date ? createdAt : new Date()
    });
};

const seedUpgradeCutoff = () =>
  seedMigrationState('20260916_backfill_app_resource_snapshots', T_UPGRADE);

const seedRawApp = async (overrides: Record<string, unknown> = {}) => {
  const doc = {
    _id: new Types.ObjectId(),
    teamId: new Types.ObjectId(),
    tmbId: new Types.ObjectId(),
    name: 'Legacy Workflow App',
    type: AppTypeEnum.workflow,
    version: 'v2',
    intro: '',
    deleteTime: null,
    createTime: T_BEFORE_PUBLISHED,
    updateTime: T_BEFORE_DRAFT,
    modules: [startNode('Draft Title')],
    edges: [],
    chatConfig: { welcomeText: 'Draft welcome' },
    ...overrides
  };
  await MongoApp.collection.insertOne(doc);
  return doc;
};

const seedRawVersion = async (appId: Types.ObjectId, overrides: Record<string, unknown> = {}) => {
  const doc = {
    _id: new Types.ObjectId(),
    appId,
    tmbId: String(new Types.ObjectId()),
    time: T_BEFORE_PUBLISHED,
    nodes: [startNode('Published Title')],
    edges: [],
    chatConfig: { welcomeText: 'Published welcome' },
    isPublish: true,
    isAutoSave: false,
    versionName: 'v1',
    resources: [],
    ...overrides
  };
  await MongoAppVersion.collection.insertOne(doc);
  return doc;
};

const seedAppWithVersion = async (
  appOverrides: Record<string, unknown> = {},
  versionOverrides: Record<string, unknown> = {}
) => {
  const app = await seedRawApp(appOverrides);
  const version = await seedRawVersion(app._id, {
    tmbId: app.tmbId ? String(app.tmbId) : String(new Types.ObjectId()),
    ...versionOverrides
  });
  return { app, version };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('backfillLegacyAppDrafts', () => {
  it('derives upgradeCutoffAt via context excluding all 10 v4.17.0 IDs and falls back to now when absent', async () => {
    const v4170Date = new Date('2026-09-01T00:00:00.000Z');
    await Promise.all(V4170_IDS.map((id) => seedMigrationState(id, v4170Date)));
    await seedMigrationState('20260916_corrupt_state', null);
    await seedMigrationState(
      '20261116_migrate_system_configs',
      new Date('2026-11-20T00:00:00.000Z')
    );
    await seedUpgradeCutoff();

    const firstRun = createContext();
    expect(await runMigration(firstRun.context)).toEqual({
      scannedCount: 0,
      recoveredCount: 0
    });
    expect(firstRun.checkpoint()).toMatchObject({
      upgradeCutoffAt: T_UPGRADE.toISOString(),
      baselineRecoveredCount: 0
    });

    await connectionMongo.connection.db
      ?.collection<{ _id: string }>(systemMigrationStateCollectionName)
      .deleteMany({ _id: { $nin: [...V4170_IDS] } });

    const before = Date.now();
    const fallbackRun = createContext();
    await runMigration(fallbackRun.context);
    const cutoffIso = String(fallbackRun.checkpoint()?.upgradeCutoffAt ?? '');
    const cutoffMs = new Date(cutoffIso).getTime();
    expect(cutoffMs).toBeGreaterThanOrEqual(before);
    expect(cutoffMs).toBeLessThanOrEqual(Date.now());
  });

  it('recovers unsynced draft with deterministic _id and authorized resources, leaves published version & apps untouched, and stays idempotent', async () => {
    await seedUpgradeCutoff();

    const owner = await getUser(`owner-${Date.now()}`);
    const other = await getUser(`other-${Date.now()}`);
    const [allowedDataset, forbiddenDataset, allowedSkill, forbiddenSkill] = await Promise.all([
      MongoDataset.create({ teamId: owner.teamId, tmbId: owner.tmbId, name: 'Allowed DS' }),
      MongoDataset.create({ teamId: other.teamId, tmbId: other.tmbId, name: 'Forbidden DS' }),
      MongoAgentSkills.create({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'Allowed Skill',
        source: AgentSkillSourceEnum.personal
      }),
      MongoAgentSkills.create({
        teamId: other.teamId,
        tmbId: other.tmbId,
        name: 'Forbidden Skill',
        source: AgentSkillSourceEnum.personal
      })
    ]);

    const appId = new Types.ObjectId();
    const publishedVersion = await seedRawVersion(appId, {
      tmbId: owner.tmbId,
      nodes: [startNode('Published Start')],
      versionName: 'v1.0'
    });
    const app = await seedRawApp({
      _id: appId,
      teamId: new Types.ObjectId(owner.teamId),
      tmbId: new Types.ObjectId(owner.tmbId),
      type: AppTypeEnum.simple,
      publishedVersionId: publishedVersion._id,
      modules: [
        startNode('Unsynced Legacy Draft'),
        datasetNode([String(allowedDataset._id), String(forbiddenDataset._id)])
      ],
      edges: [
        {
          source: 'start-node',
          target: 'dataset-node',
          sourceHandle: 'start-node-source-right',
          targetHandle: 'dataset-node-target-left'
        },
        {
          source: 'start-node',
          target: 'nonexistent-node',
          sourceHandle: 'start-node-source-right',
          targetHandle: 'nonexistent-node-target-left'
        }
      ],
      resourceRefs: { skillIds: [String(allowedSkill._id), String(forbiddenSkill._id)] }
    });

    const { context, checkpoint } = createContext();
    expect(await runMigration(context)).toEqual({ scannedCount: 1, recoveredCount: 1 });
    expect(checkpoint()).toEqual({
      version: 1,
      upgradeCutoffAt: T_UPGRADE.toISOString(),
      endId: String(appId),
      lastId: String(appId),
      total: 1,
      scannedCount: 1,
      baselineRecoveredCount: 0
    });

    const versions = await MongoAppVersion.collection
      .find({ appId })
      .sort({ time: -1, _id: -1 })
      .toArray();
    expect(versions).toHaveLength(2);
    expect(String(versions[0]._id)).toBe(String(buildRecoveredDraftVersionId(appId)));
    expect(versions[0]).toMatchObject({
      isPublish: false,
      isAutoSave: false,
      tmbId: owner.tmbId,
      resources: [
        { type: 'dataset', id: String(allowedDataset._id) },
        { type: 'skill', id: String(allowedSkill._id) }
      ]
    });
    expect(versions[0].versionName).toBeUndefined();
    expect(versions[0]._legacyDraftMigrationLock).toBeUndefined();
    expect(versions[1]._legacyDraftMigrationLock).toBeUndefined();
    expect((versions[0].time as Date).getTime()).toBe(T_BEFORE_DRAFT.getTime());

    const draft = await getAppDraftWorkflow(String(appId));
    expect(draft.nodes[0].name).toBe('Unsynced Legacy Draft');
    expect(draft.edges).toHaveLength(1);
    expect(draft.chatConfig.welcomeText).toBe('Draft welcome');

    const published = await getAppLatestVersion(String(appId));
    expect(published.versionId).toBe(String(publishedVersion._id));
    expect(published.nodes[0].name).toBe('Published Start');

    const storedApp = await MongoApp.collection.findOne({ _id: appId });
    expect(String(storedApp?.publishedVersionId)).toBe(String(publishedVersion._id));
    expect(storedApp?._legacyDraftMigrationLock).toBeUndefined();
    expect(storedApp?.modules).toEqual(app.modules);
    expect(storedApp?.edges).toEqual(app.edges);
    expect(storedApp?.chatConfig).toEqual(app.chatConfig);

    // 独立完整重跑必须严格幂等且净恢复数为 0
    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId })).toBe(2);
  });

  it('encodes inline toolSet JSON schemas with dotted/dollar keys on write and stays idempotent on replay', async () => {
    await seedUpgradeCutoff();

    const { app } = await seedAppWithVersion(
      {
        modules: [
          startNode('With Inline ToolSet'),
          {
            nodeId: 'inline-toolset',
            name: 'Inline MCP ToolSet',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com/sse',
                toolList: [
                  {
                    name: 'query',
                    description: 'Query with dotted property',
                    inputSchema: JSON.stringify({
                      $schema: 'https://json-schema.org/draft/2020-12/schema',
                      type: 'object',
                      properties: { 'a.b': { type: 'string' } }
                    })
                  }
                ]
              }
            }
          }
        ],
        chatConfig: {}
      },
      { nodes: [startNode('Old Version')], chatConfig: {} }
    );

    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 1
    });

    const storedLatest = await MongoAppVersion.collection.findOne(
      { appId: app._id },
      { sort: { time: -1, _id: -1 } }
    );
    const storedSchema =
      storedLatest?.nodes?.[1]?.toolConfig?.mcpToolSet?.toolList?.[0]?.inputSchema;
    expect(typeof storedSchema).toBe('string');
    expect(storedSchema).toContain('a.b');

    const draft = await getAppDraftWorkflow(String(app._id));
    expect(
      draft.nodes[1]?.toolConfig?.mcpToolSet && 'toolList' in draft.nodes[1].toolConfig.mcpToolSet
    ).toBe(true);

    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(2);
  });

  it.each([
    {
      label: 'older app.updateTime falls back to latestVersion.time + 1',
      updateTime: new Date('2026-07-01T00:00:00.000Z'),
      assertTime: (ms: number) => {
        expect(ms).toBe(T_BEFORE_PUBLISHED.getTime() + 1);
      }
    },
    {
      label: 'corrupt future app.updateTime is clamped to now while remaining > latestVersion.time',
      updateTime: new Date(Date.now() + 86_400_000),
      assertTime: (ms: number, beforeMs: number) => {
        expect(ms).toBeGreaterThanOrEqual(beforeMs);
        expect(ms).toBeLessThanOrEqual(Date.now());
        expect(ms).toBeGreaterThan(T_BEFORE_PUBLISHED.getTime());
      }
    }
  ])('clamps draftTime correctly when $label', async ({ updateTime, assertTime }) => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion({ updateTime, chatConfig: {} }, { chatConfig: {} });

    const beforeMs = Date.now();
    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 1
    });
    const latest = await MongoAppVersion.findOne({ appId: app._id })
      .sort({ time: -1, _id: -1 })
      .lean();
    assertTime(latest!.time.getTime(), beforeMs);
  });

  it.each([
    {
      label: 'post-upgrade manual save',
      time: T_AFTER_UPGRADE,
      isPublish: false,
      isAutoSave: false
    },
    { label: 'exact cutoff publish', time: T_UPGRADE, isPublish: true, isAutoSave: false },
    { label: 'post-upgrade autoSave', time: T_AFTER_UPGRADE, isPublish: false, isAutoSave: true }
  ])('skips $label (time >= T_upgrade)', async ({ time, isPublish, isAutoSave }) => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion({}, { time, isPublish, isAutoSave });

    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });

  it('skips already-synced apps despite later updateTime, key order, undefined fields, or Mongoose empty chatConfig arrays', async () => {
    await seedUpgradeCutoff();

    const { app } = await seedAppWithVersion(
      {
        updateTime: T_AFTER_UPGRADE,
        modules: [
          {
            outputs: [],
            inputs: [],
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            name: 'Synced Node',
            nodeId: 'start-node',
            intro: undefined
          }
        ],
        chatConfig: { welcomeText: 'Same welcome' }
      },
      {
        nodes: [startNode('Synced Node')],
        chatConfig: { welcomeText: 'Same welcome', variables: [], entryPoints: [] }
      }
    );

    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });

  it.each([
    {
      label: 'mcpToolSet',
      overrides: {
        type: AppTypeEnum.mcpToolSet,
        modules: [
          getMCPToolSetRuntimeNode({
            url: 'https://mcp.example.com/sse',
            toolList: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }]
          })
        ]
      }
    },
    {
      label: 'httpToolSet',
      overrides: {
        type: AppTypeEnum.httpToolSet,
        modules: [
          getHTTPToolSetRuntimeNode({
            baseUrl: 'https://http.example.com',
            toolList: [{ name: 'ping', description: 'Ping', path: '/ping', method: 'GET' }]
          })
        ]
      }
    },
    { label: 'folder', overrides: { type: AppTypeEnum.folder } },
    { label: 'toolFolder', overrides: { type: AppTypeEnum.toolFolder } },
    { label: 'chatAgent', overrides: { type: AppTypeEnum.chatAgent } },
    { label: 'soft-deleted app', overrides: { deleteTime: T_BEFORE_DRAFT } },
    { label: 'empty modules', overrides: { modules: [] } },
    {
      label: 'V1 legacy workflow',
      overrides: { modules: [{ moduleId: 'userGuide', flowType: 'userGuide' }] }
    }
  ])('skips ineligible candidate: $label', async ({ overrides }) => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion(overrides);

    const result = await runMigration(createContext().context);
    expect(result.recoveredCount).toBe(0);
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });

  it('skips apps without any version and ignores non-ObjectId _id legacy records', async () => {
    await seedUpgradeCutoff();

    await connectionMongo.connection.db
      ?.collection<{ _id: string } & Record<string, unknown>>(MongoApp.collection.collectionName)
      .insertOne({
        _id: 'legacy-non-objectid-app',
        teamId: new Types.ObjectId(),
        tmbId: new Types.ObjectId(),
        name: 'Non-ObjectId App',
        type: AppTypeEnum.workflow,
        deleteTime: null,
        modules: [startNode('Non ObjectId')]
      });
    const noVersionApp = await seedRawApp({ type: AppTypeEnum.workflowTool });

    expect(await runMigration(createContext().context)).toEqual({
      scannedCount: 1,
      recoveredCount: 0
    });
    expect(await MongoAppVersion.countDocuments({ appId: noVersionApp._id })).toBe(0);
  });

  it('deduplicates dual concurrent backfills via deterministic _id and WiredTiger write locks without leaving transient lock fields', async () => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion();

    const [first, second] = await Promise.all([
      backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt: T_UPGRADE }),
      backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt: T_UPGRADE })
    ]);

    expect(first.failures.size).toBe(0);
    expect(second.failures.size).toBe(0);

    const versions = await MongoAppVersion.collection
      .find({ appId: app._id })
      .sort({ time: -1, _id: -1 })
      .toArray();
    expect(versions).toHaveLength(2);
    expect(String(versions[0]._id)).toBe(String(buildRecoveredDraftVersionId(app._id)));
    expect(versions.every((doc) => doc._legacyDraftMigrationLock === undefined)).toBe(true);

    const storedApp = await MongoApp.collection.findOne({ _id: app._id });
    expect(storedApp?._legacyDraftMigrationLock).toBeUndefined();
  });

  it.each(['new-version', 'autosave-time-bump', 'soft-delete'] as const)(
    'prevents orphan or duplicate draft via real WiredTiger WriteConflict when a concurrent %s commits after pre-read',
    async (raceMode) => {
      await seedUpgradeCutoff();

      const { app, version } = await seedAppWithVersion(
        { modules: [startNode(`Legacy Draft ${raceMode}`)] },
        {
          isPublish: raceMode !== 'autosave-time-bump',
          isAutoSave: raceMode === 'autosave-time-bump',
          nodes: [startNode(`Initial ${raceMode}`)]
        }
      );

      const origFindOneAndUpdate = MongoApp.collection.findOneAndUpdate.bind(MongoApp.collection);
      let injected = false;
      vi.spyOn(MongoApp.collection, 'findOneAndUpdate').mockImplementation(
        async (...args: Parameters<typeof MongoApp.collection.findOneAndUpdate>) => {
          if (!injected) {
            injected = true;
            if (raceMode === 'new-version') {
              await seedRawVersion(app._id, {
                tmbId: String(app.tmbId),
                time: T_AFTER_UPGRADE,
                isPublish: false,
                nodes: [startNode('Concurrent User Save')]
              });
              await MongoApp.collection.updateOne(
                { _id: app._id },
                { $set: { updateTime: T_AFTER_UPGRADE } }
              );
            } else if (raceMode === 'autosave-time-bump') {
              await MongoAppVersion.collection.updateOne(
                { _id: version._id },
                { $set: { time: T_AFTER_UPGRADE, nodes: [startNode('Concurrent AutoSave')] } }
              );
              await MongoApp.collection.updateOne(
                { _id: app._id },
                { $set: { updateTime: T_AFTER_UPGRADE } }
              );
            } else {
              await MongoApp.collection.updateOne(
                { _id: app._id },
                { $set: { deleteTime: T_AFTER_UPGRADE } }
              );
            }
          }
          return origFindOneAndUpdate(...args);
        }
      );

      expect(await runMigration(createContext().context)).toEqual({
        scannedCount: 1,
        recoveredCount: 0
      });
      expect(injected).toBe(true);
      expect(
        await MongoAppVersion.countDocuments({ _id: buildRecoveredDraftVersionId(app._id) })
      ).toBe(0);
      expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(
        raceMode === 'new-version' ? 2 : 1
      );
      if (raceMode !== 'soft-delete') {
        expect((await getAppDraftWorkflow(String(app._id))).nodes[0].name).toBe(
          raceMode === 'new-version' ? 'Concurrent User Save' : 'Concurrent AutoSave'
        );
      }
    }
  );

  it.each([
    {
      label: 'recomputes updated model when apps.modules changes in-place before app lock',
      mode: 'app-only' as const,
      expectedRecoveredCount: 1,
      expectedModel: 'replacement-model'
    },
    {
      label: 'skips when in-place model replacement brings apps.modules and latestVersion in sync',
      mode: 'both' as const,
      expectedRecoveredCount: 0,
      expectedModel: 'replacement-model'
    },
    {
      label: 'skips when latestVersion changes in-place before version lock to match apps.modules',
      mode: 'version-only' as const,
      expectedRecoveredCount: 0,
      expectedModel: 'retired-model'
    }
  ])(
    'detects stale snapshot on concurrent in-place model update and $label',
    async ({ mode, expectedRecoveredCount, expectedModel }) => {
      await seedUpgradeCutoff();

      const { app, version } = await seedAppWithVersion(
        {
          modules: [startNode('Draft'), chatModelNode('retired-model')],
          chatConfig: {}
        },
        {
          nodes: [
            startNode(mode === 'app-only' ? 'Published' : 'Draft'),
            chatModelNode('published-model')
          ],
          chatConfig: {}
        }
      );

      let injected = false;
      if (mode === 'version-only') {
        const origVersionLock = MongoAppVersion.collection.findOneAndUpdate.bind(
          MongoAppVersion.collection
        );
        vi.spyOn(MongoAppVersion.collection, 'findOneAndUpdate').mockImplementation(
          async (...args: Parameters<typeof MongoAppVersion.collection.findOneAndUpdate>) => {
            if (!injected) {
              injected = true;
              await MongoAppVersion.collection.updateOne(
                { _id: version._id },
                { $set: { nodes: [startNode('Draft'), chatModelNode(expectedModel)] } }
              );
            }
            return origVersionLock(...args);
          }
        );
      } else {
        const origAppLock = MongoApp.collection.findOneAndUpdate.bind(MongoApp.collection);
        vi.spyOn(MongoApp.collection, 'findOneAndUpdate').mockImplementation(
          async (...args: Parameters<typeof MongoApp.collection.findOneAndUpdate>) => {
            if (!injected) {
              injected = true;
              await MongoApp.collection.updateOne(
                { _id: app._id },
                { $set: { modules: [startNode('Draft'), chatModelNode(expectedModel)] } }
              );
              if (mode === 'both') {
                await MongoAppVersion.collection.updateOne(
                  { _id: version._id },
                  { $set: { nodes: [startNode('Draft'), chatModelNode(expectedModel)] } }
                );
              }
            }
            return origAppLock(...args);
          }
        );
      }

      expect(await runMigration(createContext().context)).toEqual({
        scannedCount: 1,
        recoveredCount: expectedRecoveredCount
      });
      expect(injected).toBe(true);
      expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(
        1 + expectedRecoveredCount
      );

      const draft = await getAppDraftWorkflow(String(app._id));
      const modelInput = draft.nodes
        .find((node) => node.nodeId === 'chat-node')
        ?.inputs.find((input) => input.key === NodeInputKeyEnum.aiModel);
      expect(modelInput?.value).toBe(expectedModel);
    }
  );

  it('stops dispatching queued items and drains in-flight work before rethrowing DbTransactionOutcomeUnknownError', async () => {
    await seedUpgradeCutoff();

    const seeded = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        seedAppWithVersion({ modules: [startNode(`Batch Draft ${index}`)], chatConfig: {} })
      )
    );
    const apps = seeded.map(({ app }) => app);
    const fatalAppId = String(apps[0]._id);
    const inFlightAppId = String(apps[1]._id);
    const queuedAppIds = new Set(apps.slice(20).map((app) => String(app._id)));

    const origFindOne = MongoAppVersion.collection.findOne.bind(MongoAppVersion.collection);
    const origInsertOne = MongoAppVersion.collection.insertOne.bind(MongoAppVersion.collection);
    const origAbort = AbortController.prototype.abort;

    let activeSlotCount = 0;
    let resolveAllSlotsOccupied!: () => void;
    const allSlotsOccupied = new Promise<void>((resolve) => {
      resolveAllSlotsOccupied = resolve;
    });
    let resolveBatchAborted!: () => void;
    const batchAborted = new Promise<void>((resolve) => {
      resolveBatchAborted = resolve;
    });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const markSlotActive = () => {
      activeSlotCount += 1;
      if (activeSlotCount === 20) {
        resolveAllSlotsOccupied();
      }
    };

    const touchedQueuedIds: string[] = [];
    let inFlightDrained = false;

    vi.spyOn(AbortController.prototype, 'abort').mockImplementation(function (
      this: AbortController,
      reason?: unknown
    ) {
      origAbort.call(this, reason);
      if (reason instanceof DbTransactionOutcomeUnknownError) {
        resolveBatchAborted();
      }
    });

    vi.spyOn(MongoAppVersion.collection, 'findOne').mockImplementation(
      async (...args: Parameters<typeof MongoAppVersion.collection.findOne>) => {
        const filter = args[0];
        const filterAppId =
          filter && typeof filter === 'object' && 'appId' in filter ? String(filter.appId) : '';
        if (queuedAppIds.has(filterAppId)) {
          touchedQueuedIds.push(filterAppId);
        }
        const doc = await origFindOne(...args);
        // 仅拦截无 session 的预读调用，占满其余 18 个并发槽位且不持有 Mongo 事务连接池。
        const options = args[1];
        const hasSession = Boolean(options && typeof options === 'object' && 'session' in options);
        if (
          !hasSession &&
          filterAppId &&
          filterAppId !== fatalAppId &&
          filterAppId !== inFlightAppId &&
          !queuedAppIds.has(filterAppId)
        ) {
          markSlotActive();
          await batchAborted;
        }
        return doc;
      }
    );

    vi.spyOn(MongoAppVersion.collection, 'insertOne').mockImplementation(
      async (...args: Parameters<typeof MongoAppVersion.collection.insertOne>) => {
        const doc = args[0];
        const insertAppId =
          doc && typeof doc === 'object' && 'appId' in doc ? String(doc.appId) : '';
        if (insertAppId === fatalAppId) {
          markSlotActive();
          await allSlotsOccupied;
          throw new DbTransactionOutcomeUnknownError(new Error('commit outcome unknown'));
        }
        if (insertAppId === inFlightAppId) {
          markSlotActive();
          await inFlightGate;
          const res = await origInsertOne(...args);
          inFlightDrained = true;
          return res;
        }
        return origInsertOne(...args);
      }
    );

    let settled = false;
    const batchPromise = backfillLegacyAppDraftBatch({ apps, upgradeCutoffAt: T_UPGRADE }).finally(
      () => {
        settled = true;
      }
    );

    await batchAborted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(inFlightDrained).toBe(false);

    releaseInFlight();
    await expect(batchPromise).rejects.toThrow(DbTransactionOutcomeUnknownError);

    expect(inFlightDrained).toBe(true);
    expect(touchedQueuedIds).toEqual([]);
    expect(
      await MongoAppVersion.countDocuments({ _id: buildRecoveredDraftVersionId(apps[1]._id) })
    ).toBe(1);
    expect(
      await MongoAppVersion.countDocuments({
        _id: { $in: apps.slice(20).map((app) => buildRecoveredDraftVersionId(app._id)) }
      })
    ).toBe(0);
  });

  it('rejects 12-char non-hex tmbId/teamId as failed records and clears deleted failed apps on retry', async () => {
    await seedUpgradeCutoff();

    const { app: badTmbApp } = await seedAppWithVersion({ tmbId: '12charstring' });
    const { app: badTeamApp } = await seedAppWithVersion({ teamId: '12charstring' });

    const state = createContext();
    await expect(runMigration(state.context)).rejects.toThrow(
      'Failed to recover 2 legacy app draft(s)'
    );
    expect(state.failures()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stageKey: 'apps',
          data: { appId: String(badTmbApp._id) },
          reason: { message: 'App has missing or invalid tmbId' }
        }),
        expect.objectContaining({
          stageKey: 'apps',
          data: { appId: String(badTeamApp._id) },
          reason: { message: 'App has missing or invalid teamId' }
        })
      ])
    );

    await MongoApp.collection.updateOne(
      { _id: badTmbApp._id },
      { $set: { tmbId: new Types.ObjectId() } }
    );
    await MongoApp.collection.updateOne(
      { _id: badTeamApp._id },
      { $set: { deleteTime: new Date() } }
    );

    expect(await runMigration(state.context)).toEqual({
      scannedCount: 2,
      recoveredCount: 1
    });
    expect(state.failures()).toEqual([]);
    expect(await MongoAppVersion.countDocuments({ appId: badTmbApp._id })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: badTeamApp._id })).toBe(1);
  });

  it('counts recovered drafts accurately even when an app is soft-deleted before final accounting', async () => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion({ modules: [startNode('Deleted After Recovery')] });

    const state = createContext();
    const realSave = state.context.saveCheckpoint.getMockImplementation()!;
    state.context.saveCheckpoint
      .mockImplementationOnce(realSave)
      .mockImplementationOnce(async (value) => {
        await realSave(value);
        // 模拟应用在草稿恢复提交后、最终计数前被用户软删。
        await MongoApp.collection.updateOne({ _id: app._id }, { $set: { deleteTime: new Date() } });
      });

    expect(await runMigration(state.context)).toEqual({
      scannedCount: 1,
      recoveredCount: 1
    });
    expect(
      await MongoAppVersion.countDocuments({ _id: buildRecoveredDraftVersionId(app._id) })
    ).toBe(1);
  });

  it('preserves exact recoveredCount across batch checkpoint crash-resume, retry crash-resume, and independent full re-run', async () => {
    await seedUpgradeCutoff();

    const { app: good1 } = await seedAppWithVersion({ modules: [startNode('Draft 1')] });
    const { app: bad } = await seedAppWithVersion({ tmbId: null, modules: [startNode('Bad')] });
    const { app: good2 } = await seedAppWithVersion({ modules: [startNode('Draft 2')] });

    const state = createContext();
    const realSave = state.context.saveCheckpoint.getMockImplementation()!;
    const realReportFailed = state.context.reportFailedRecords.getMockImplementation()!;

    // 1. 首批提交后、checkpoint 写入前崩溃：good1 已落库，bad 错误快照已先于 checkpoint 持久化。
    state.context.saveCheckpoint
      .mockImplementationOnce(realSave)
      .mockRejectedValueOnce(new Error('checkpoint write failed'));

    await expect(runMigration(state.context)).rejects.toThrow('checkpoint write failed');
    expect(state.failures()).toEqual([
      expect.objectContaining({
        stageKey: 'apps',
        data: { appId: String(bad._id) },
        reason: { message: 'App has missing or invalid tmbId' }
      })
    ]);
    expect(state.context.reportFailedRecords.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      state.context.saveCheckpoint.mock.invocationCallOrder.at(-1)!
    );
    expect(await MongoAppVersion.countDocuments({ appId: good1._id })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: good2._id })).toBe(1);

    // 2. 断点续跑完成剩余批次：good2 落库，bad 仍未修复而显式失败。
    state.context.saveCheckpoint.mockImplementation(realSave);
    await expect(runMigration(state.context)).rejects.toThrow(
      'Failed to recover 1 legacy app draft(s)'
    );
    expect(await MongoAppVersion.countDocuments({ appId: good1._id })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: good2._id })).toBe(2);

    // 3. 修复 bad 后重试，模拟 bad 已落库但清理失败快照前崩溃。
    await MongoApp.collection.updateOne(
      { _id: bad._id },
      { $set: { tmbId: new Types.ObjectId() } }
    );
    state.context.reportFailedRecords.mockRejectedValueOnce(new Error('retry crash after commit'));
    await expect(runMigration(state.context)).rejects.toThrow('retry crash after commit');
    expect(await MongoAppVersion.countDocuments({ appId: bad._id })).toBe(2);

    // 4. 再次续跑：即使经过两次中途崩溃，最终 recoveredCount 仍精确等于 3。
    state.context.reportFailedRecords.mockImplementation(realReportFailed);
    expect(await runMigration(state.context)).toEqual({
      scannedCount: 3,
      recoveredCount: 3
    });
    expect(state.failures()).toEqual([]);
    expect(state.context.reportProgress).toHaveBeenLastCalledWith({
      key: 'apps',
      status: SystemMigrationStatusEnum.succeeded,
      current: 3,
      total: 3
    });

    // 5. 独立完整重跑（全新空 checkpoint）：基线为 3，净恢复数为 0。
    const freshRun = createContext();
    expect(await runMigration(freshRun.context)).toEqual({
      scannedCount: 3,
      recoveredCount: 0
    });
    expect(freshRun.checkpoint()).toMatchObject({ baselineRecoveredCount: 3 });
  });

  it('stops immediately without writing data, recording abort failures, or marking succeeded on lease loss or abort', async () => {
    await seedUpgradeCutoff();
    const { app } = await seedAppWithVersion();

    const leaseState = createContext();
    leaseState.context.assertActive.mockRejectedValueOnce(new Error('lease lost'));
    await expect(runMigration(leaseState.context)).rejects.toThrow('lease lost');
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
    expect(
      leaseState.context.reportProgress.mock.calls.some(
        ([progress]) => progress.status === SystemMigrationStatusEnum.succeeded
      )
    ).toBe(false);

    const abortState = createContext();
    const controller = new AbortController();
    controller.abort(new Error('runner stopped'));
    abortState.context.signal = controller.signal;
    await expect(runMigration(abortState.context)).rejects.toThrow('runner stopped');
    expect(abortState.failures()).toEqual([]);
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });
});
