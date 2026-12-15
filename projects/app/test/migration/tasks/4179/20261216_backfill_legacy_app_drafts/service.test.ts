import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types, type ClientSession } from '@fastgpt/service/common/mongo';
import * as sessionRunModule from '@fastgpt/service/common/mongo/sessionRun';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import * as appResourcePermission from '@fastgpt/service/support/permission/app/resource';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import {
  backfillLegacyAppDraftBatch,
  initializeLegacyDraftSnapshot,
  readLegacyDraftCandidateBatch,
  readLegacyDraftCandidateRecordsByIds
} from '@/migration/tasks/4179/20261216_backfill_legacy_app_drafts/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const teamId = new Types.ObjectId('65f000000000000000000081');
const tmbId = new Types.ObjectId('65f000000000000000000082');
const upgradeCutoffAt = new Date('2026-09-16T00:00:00.000Z');

const runCompetingTransaction = async (
  action: (session: ClientSession) => Promise<unknown>
): Promise<unknown> => {
  const session = await connectionMongo.startSession();
  try {
    session.startTransaction();
    try {
      await action(session);
      await session.commitTransaction();
      return undefined;
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction();
      }
      return error;
    }
  } finally {
    await session.endSession();
  }
};

const makeNode = (
  name = 'Start',
  extra: Record<string, unknown> = {},
  flowNodeType = FlowNodeTypeEnum.workflowStart
) => ({
  nodeId: 'start-node',
  name,
  flowNodeType,
  inputs: [],
  outputs: [],
  ...extra
});

const makeChatNode = (name: string, model: string) =>
  makeNode(
    name,
    {
      nodeId: 'chat-node',
      inputs: [
        {
          key: 'model',
          label: 'Model',
          renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
          value: model
        }
      ]
    },
    FlowNodeTypeEnum.chatNode
  );

const seedAppWithVersion = async ({
  app: appOverrides = {},
  version: versionOverrides,
  skipVersion = false
}: {
  app?: Record<string, unknown>;
  version?: Record<string, unknown>;
  skipVersion?: boolean;
} = {}) => {
  const appId =
    appOverrides._id instanceof Types.ObjectId ? appOverrides._id : new Types.ObjectId();
  const app = {
    _id: appId,
    teamId,
    tmbId,
    name: 'Workflow app',
    type: AppTypeEnum.workflow,
    deleteTime: null,
    updateTime: new Date('2026-08-10T00:00:00.000Z'),
    modules: [makeNode('Draft Start')],
    edges: [],
    chatConfig: { welcomeText: 'Draft welcome' },
    resourceRefs: { skillIds: ['legacy-skill'] },
    ...appOverrides
  };
  await MongoApp.collection.insertOne(app);

  const version = skipVersion
    ? undefined
    : {
        _id: new Types.ObjectId(),
        appId,
        tmbId: String(tmbId),
        time: new Date('2026-08-01T00:00:00.000Z'),
        isPublish: true,
        versionName: 'v1',
        nodes: [makeNode('Published Start')],
        edges: [],
        chatConfig: { welcomeText: 'Published welcome' },
        resources: [],
        ...versionOverrides
      };
  if (version) await MongoAppVersion.collection.insertOne(version);

  return { app, version };
};

describe('20261216_backfill_legacy_app_drafts service', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementation(
      async ({ resources }) => resources
    );
    await Promise.all([
      MongoApp.deleteMany({}),
      MongoAppVersion.deleteMany({}),
      MongoUser.deleteMany({}),
      MongoTeam.deleteMany({}),
      MongoTeamMember.deleteMany({})
    ]);
  });

  it('recovers an unsynced legacy draft cleanly without modifying published version, apps doc, or leaving lock field', async () => {
    const publishedVersionId = new Types.ObjectId();
    const { app } = await seedAppWithVersion({
      app: { publishedVersionId, type: AppTypeEnum.simple, parentId: new Types.ObjectId() },
      version: { _id: publishedVersionId }
    });

    const snapshot = await initializeLegacyDraftSnapshot();
    expect(snapshot).toEqual({ endId: String(app._id), total: 1 });

    const batch = await readLegacyDraftCandidateBatch({
      lastId: null,
      endId: snapshot.endId!,
      limit: 10
    });
    await expect(backfillLegacyAppDraftBatch({ apps: batch, upgradeCutoffAt })).resolves.toEqual(
      []
    );

    const versions = await MongoAppVersion.collection
      .find({ appId: app._id })
      .sort({ time: -1, _id: -1 })
      .toArray();
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({
      appId: app._id,
      tmbId: String(tmbId),
      time: app.updateTime,
      isPublish: false,
      isAutoSave: false,
      nodes: [makeNode('Draft Start')],
      chatConfig: {
        welcomeText: 'Draft welcome',
        welcomeConfig: { welcomeText: 'Draft welcome' }
      },
      resources: [{ type: 'skill', id: 'legacy-skill' }]
    });
    expect(versions[0]).not.toHaveProperty('versionName');
    expect(versions[1]).not.toHaveProperty('_legacyDraftMigrationLock');

    const draft = await getAppDraftWorkflow(String(app._id));
    expect(draft.nodes[0]?.name).toBe('Draft Start');
    expect(draft.chatConfig.welcomeText).toBe('Draft welcome');

    const published = await getAppLatestVersion(String(app._id));
    expect(published.versionId).toBe(String(publishedVersionId));
    expect(published.nodes[0]?.name).toBe('Published Start');

    const storedApp = await MongoApp.collection.findOne({ _id: app._id });
    expect(storedApp).toMatchObject({
      publishedVersionId,
      modules: app.modules,
      edges: app.edges,
      chatConfig: app.chatConfig
    });
    expect(storedApp).not.toHaveProperty('_legacyDraftMigrationLock');
  });

  it('computes draftTime with future updateTime clamped to now and always > latestVersion.time', async () => {
    const futureNow = Date.now() + 86_400_000;
    const olderUpdate = await seedAppWithVersion({
      app: { updateTime: new Date('2026-07-01T00:00:00.000Z') },
      version: { time: new Date('2026-08-01T00:00:00.000Z') }
    });
    const futureUpdate = await seedAppWithVersion({
      app: { type: AppTypeEnum.workflowTool, updateTime: new Date(futureNow) },
      version: { time: new Date('2026-08-01T00:00:00.000Z') }
    });
    const clockSkew = await seedAppWithVersion({
      app: { updateTime: new Date('2026-08-01T00:00:00.000Z') },
      version: { time: new Date(futureNow - 10_000) }
    });

    const before = Date.now();
    await expect(
      backfillLegacyAppDraftBatch({
        apps: [olderUpdate.app, futureUpdate.app, clockSkew.app],
        upgradeCutoffAt: new Date(futureNow)
      })
    ).resolves.toEqual([]);
    const after = Date.now();

    const getDraftTime = async (appId: Types.ObjectId) =>
      (await MongoAppVersion.collection.findOne({ appId, isPublish: false }))?.time;

    expect(await getDraftTime(olderUpdate.app._id)).toEqual(
      new Date(olderUpdate.version!.time.getTime() + 1)
    );
    const futureDraftTime = (await getDraftTime(futureUpdate.app._id))!.getTime();
    expect(futureDraftTime).toBeGreaterThanOrEqual(before);
    expect(futureDraftTime).toBeLessThanOrEqual(after);
    expect(await getDraftTime(clockSkew.app._id)).toEqual(
      new Date(clockSkew.version!.time.getTime() + 1)
    );
  });

  it.each([
    { label: 'manual save at cutoff', time: upgradeCutoffAt, isPublish: false, isAutoSave: false },
    {
      label: 'publish after cutoff',
      time: new Date(upgradeCutoffAt.getTime() + 1_000),
      isPublish: true,
      isAutoSave: false
    },
    {
      label: 'auto-save after cutoff',
      time: new Date(upgradeCutoffAt.getTime() + 5_000),
      isPublish: false,
      isAutoSave: true
    }
  ])('skips post-upgrade $label', async ({ time, isPublish, isAutoSave }) => {
    const { app } = await seedAppWithVersion({ version: { time, isPublish, isAutoSave } });
    await expect(backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt })).resolves.toEqual(
      []
    );
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });

  it('skips already-synced apps despite later updateTime, key order, undefined fields, or default empty chatConfig arrays', async () => {
    const { app } = await seedAppWithVersion({
      app: {
        updateTime: new Date('2026-09-10T00:00:00.000Z'),
        modules: [
          {
            id: 'react-flow-id',
            outputs: [],
            inputs: [],
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            name: 'Synced Start',
            nodeId: 'node-1',
            intro: undefined
          }
        ],
        edges: [
          { source: 'node-1', target: 'node-2', sourceHandle: 'out', targetHandle: 'in' },
          { source: 'broken-edge' }
        ],
        chatConfig: { _id: new Types.ObjectId(), welcomeText: 'Same' }
      },
      version: {
        nodes: [makeNode('Synced Start', { nodeId: 'node-1' })],
        edges: [{ targetHandle: 'in', sourceHandle: 'out', target: 'node-2', source: 'node-1' }],
        chatConfig: { welcomeText: 'Same', variables: [], entryPoints: [] }
      }
    });

    await expect(backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt })).resolves.toEqual(
      []
    );
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(1);
  });

  it.each([
    { label: 'mcpToolSet', app: { type: AppTypeEnum.mcpToolSet } },
    { label: 'httpToolSet', app: { type: AppTypeEnum.httpToolSet } },
    { label: 'folder', app: { type: AppTypeEnum.folder } },
    { label: 'toolFolder', app: { type: AppTypeEnum.toolFolder } },
    { label: 'httpPlugin', app: { type: AppTypeEnum.httpPlugin } },
    { label: 'chatAgent', app: { type: AppTypeEnum.chatAgent } },
    { label: 'soft-deleted', app: { deleteTime: new Date('2026-08-20T00:00:00.000Z') } },
    { label: 'empty modules', app: { modules: [] } },
    { label: 'V1 workflow', app: { modules: [{ moduleId: 'userGuide', flowType: 'userGuide' }] } },
    { label: 'no version', app: {}, skipVersion: true }
  ])('skips excluded candidate: $label', async ({ app: appOverrides, skipVersion }) => {
    const { app } = await seedAppWithVersion({ app: appOverrides, skipVersion });
    const snapshot = await initializeLegacyDraftSnapshot();
    const candidates = snapshot.endId
      ? await readLegacyDraftCandidateBatch({ lastId: null, endId: snapshot.endId, limit: 10 })
      : [];
    await expect(
      backfillLegacyAppDraftBatch({ apps: candidates.length ? candidates : [app], upgradeCutoffAt })
    ).resolves.toEqual([]);
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(skipVersion ? 0 : 1);
  });

  it('recovers active app with omitted deleteTime and deduplicates dual concurrent backfills with toolSet encoding', async () => {
    const { app } = await seedAppWithVersion({
      app: {
        deleteTime: undefined,
        modules: [
          makeNode(
            'MCP Toolset',
            {
              nodeId: 'toolset-1',
              pluginId: 'mcp-123',
              toolConfig: {
                mcpToolSet: {
                  url: 'https://example.com/mcp',
                  toolList: [
                    {
                      name: 'search',
                      description: 'Search',
                      inputSchema: { type: 'object', properties: { 'a.b': { type: 'string' } } }
                    }
                  ]
                }
              }
            },
            FlowNodeTypeEnum.toolSet
          )
        ]
      }
    });
    await MongoApp.collection.updateOne({ _id: app._id }, { $unset: { deleteTime: '' } });

    const snapshot = await initializeLegacyDraftSnapshot();
    expect(snapshot.total).toBe(1);
    const batch = await readLegacyDraftCandidateBatch({
      lastId: null,
      endId: snapshot.endId!,
      limit: 10
    });

    // 双并发恢复同一应用：确定性 _id 与写锁保证仅写入 1 条恢复草稿且零失败。
    const [first, second] = await Promise.all([
      backfillLegacyAppDraftBatch({ apps: batch, upgradeCutoffAt }),
      backfillLegacyAppDraftBatch({ apps: batch, upgradeCutoffAt })
    ]);
    expect(first).toEqual([]);
    expect(second).toEqual([]);
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: app._id, isPublish: false })).toBe(1);

    await expect(backfillLegacyAppDraftBatch({ apps: batch, upgradeCutoffAt })).resolves.toEqual(
      []
    );
    expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(2);
  });

  it.each(['softDeleteApp', 'updateLatestVersion'] as const)(
    'raises real Mongo WriteConflict (112) when a competing transaction runs after tx lock and before insertOne (%s)',
    async (raceKind) => {
      const { app, version } = await seedAppWithVersion({
        version:
          raceKind === 'updateLatestVersion'
            ? { isPublish: false, isAutoSave: true }
            : { isPublish: true }
      });

      const originalInsertOne = MongoAppVersion.collection.insertOne.bind(
        MongoAppVersion.collection
      );
      let competingError: unknown;

      vi.spyOn(MongoAppVersion.collection, 'insertOne').mockImplementationOnce(async (...args) => {
        competingError = await runCompetingTransaction(async (session) => {
          if (raceKind === 'softDeleteApp') {
            await MongoApp.collection.updateOne(
              { _id: app._id },
              { $set: { deleteTime: new Date() } },
              { session, maxTimeMS: 5_000 }
            );
          } else {
            await MongoAppVersion.collection.updateOne(
              { _id: version!._id },
              { $set: { time: new Date(upgradeCutoffAt.getTime() + 10_000) } },
              { session, maxTimeMS: 5_000 }
            );
          }
        });
        return originalInsertOne(...args);
      });

      await expect(backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt })).resolves.toEqual(
        []
      );

      // 真实副本集写冲突：若移除事务内 $set/$unset 文档锁，竞争事务会静默提交且不会返回 112。
      expect(competingError).toMatchObject({ code: 112 });

      const storedApp = await MongoApp.collection.findOne({ _id: app._id });
      expect(storedApp?.deleteTime).toBeNull();
      expect(storedApp).not.toHaveProperty('_legacyDraftMigrationLock');

      const storedOriginalVersion = await MongoAppVersion.collection.findOne({ _id: version!._id });
      expect(storedOriginalVersion?.time).toEqual(version!.time);
      expect(storedOriginalVersion).not.toHaveProperty('_legacyDraftMigrationLock');

      const versions = await MongoAppVersion.collection
        .find({ appId: app._id })
        .sort({ time: -1, _id: -1 })
        .toArray();
      expect(versions).toHaveLength(2);
      expect(versions[0]?.isPublish).toBe(false);
    }
  );

  it.each(['publish', 'softDelete'] as const)(
    'skips cleanly when %s commits before transaction lock',
    async (raceKind) => {
      const { app, version } = await seedAppWithVersion({ version: { isPublish: true } });

      vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementationOnce(
        async ({ resources }) => {
          if (raceKind === 'publish') {
            await MongoAppVersion.collection.insertOne({
              ...version!,
              _id: new Types.ObjectId(),
              time: new Date(upgradeCutoffAt.getTime() + 10_000)
            });
          } else {
            await MongoApp.collection.updateOne(
              { _id: app._id },
              { $set: { deleteTime: new Date() } }
            );
          }
          return resources;
        }
      );

      await expect(backfillLegacyAppDraftBatch({ apps: [app], upgradeCutoffAt })).resolves.toEqual(
        []
      );
      expect(await MongoAppVersion.countDocuments({ appId: app._id })).toBe(
        raceKind === 'publish' ? 2 : 1
      );
      expect(await MongoAppVersion.countDocuments({ appId: app._id, isPublish: false })).toBe(0);
    }
  );

  it('recomputes fresh workflow when in-place model replacement updates apps and app_versions before commit', async () => {
    const stillDifferent = await seedAppWithVersion({
      app: { modules: [makeChatNode('Draft Chat', 'retired-model')] },
      version: { nodes: [makeChatNode('Published Chat', 'retired-model')] }
    });
    vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementationOnce(
      async ({ resources }) => {
        await Promise.all([
          MongoApp.collection.updateOne(
            { _id: stillDifferent.app._id },
            { $set: { modules: [makeChatNode('Draft Chat', 'replacement-model')] } }
          ),
          MongoAppVersion.collection.updateOne(
            { _id: stillDifferent.version!._id },
            { $set: { nodes: [makeChatNode('Published Chat', 'replacement-model')] } }
          )
        ]);
        return resources;
      }
    );

    await expect(
      backfillLegacyAppDraftBatch({ apps: [stillDifferent.app], upgradeCutoffAt })
    ).resolves.toEqual([]);
    const recoveredDraft = await MongoAppVersion.collection.findOne({
      appId: stillDifferent.app._id,
      isPublish: false
    });
    expect(recoveredDraft?.nodes?.[0]?.inputs?.[0]?.value).toBe('replacement-model');

    // 若原地模型替换使 apps 与 app_versions 恢复一致，重算后应直接跳过而不写草稿。
    const becomesSynced = await seedAppWithVersion({
      app: { modules: [makeChatNode('Same Chat', 'retired-model')], chatConfig: {} },
      version: { nodes: [makeChatNode('Same Chat', 'replacement-model')], chatConfig: {} }
    });
    vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementationOnce(
      async ({ resources }) => {
        await MongoApp.collection.updateOne(
          { _id: becomesSynced.app._id },
          { $set: { modules: [makeChatNode('Same Chat', 'replacement-model')] } }
        );
        return resources;
      }
    );

    await expect(
      backfillLegacyAppDraftBatch({ apps: [becomesSynced.app], upgradeCutoffAt })
    ).resolves.toEqual([]);
    expect(await MongoAppVersion.countDocuments({ appId: becomesSynced.app._id })).toBe(1);
  });

  it('reports missing or invalid tmbId/teamId without aborting sibling apps', async () => {
    const badApps = await Promise.all([
      seedAppWithVersion({ app: { tmbId: undefined } }),
      seedAppWithVersion({ app: { tmbId: 'not-an-object-id' } }),
      seedAppWithVersion({ app: { teamId: undefined } }),
      seedAppWithVersion({ app: { teamId: 'not-a-team-id' } })
    ]);
    const valid = await seedAppWithVersion();

    const reread = await readLegacyDraftCandidateRecordsByIds([
      'not-an-object-id',
      ...badApps.map(({ app }) => String(app._id)),
      String(valid.app._id)
    ]);
    expect(reread).toHaveLength(5);

    const failures = await backfillLegacyAppDraftBatch({ apps: reread, upgradeCutoffAt });
    expect(failures).toHaveLength(4);
    expect(failures).toEqual(
      expect.arrayContaining([
        { appId: String(badApps[0].app._id), message: 'App has missing or invalid tmbId' },
        { appId: String(badApps[1].app._id), message: 'App has missing or invalid tmbId' },
        { appId: String(badApps[2].app._id), message: 'App has missing or invalid teamId' },
        { appId: String(badApps[3].app._id), message: 'App has missing or invalid teamId' }
      ])
    );
    expect(await MongoAppVersion.countDocuments({ appId: valid.app._id })).toBe(2);
    expect(await MongoAppVersion.countDocuments({ appId: valid.app._id, isPublish: false })).toBe(
      1
    );
  });

  it('enforces real app.teamId tenant boundary when filtering authorized resources', async () => {
    vi.restoreAllMocks();
    const [ownerA, ownerB] = await Promise.all([
      MongoUser.create({ username: 'owner-a', password: 'password-a' }),
      MongoUser.create({ username: 'owner-b', password: 'password-b' })
    ]);
    const [teamA, teamB] = await Promise.all([
      MongoTeam.create({ name: 'Team A', ownerId: ownerA._id, avatar: '', balance: 0 }),
      MongoTeam.create({ name: 'Team B', ownerId: ownerB._id, avatar: '', balance: 0 })
    ]);
    const [memberA, memberB] = await Promise.all([
      MongoTeamMember.create({
        teamId: teamA._id,
        userId: ownerA._id,
        name: 'Member A',
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        defaultTeam: true
      }),
      MongoTeamMember.create({
        teamId: teamB._id,
        userId: ownerB._id,
        name: 'Member B',
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        defaultTeam: true
      })
    ]);
    const [sameTeamAgent, otherTeamAgent] = await Promise.all([
      MongoApp.create({
        teamId: teamA._id,
        tmbId: memberA._id,
        name: 'Same Team Agent',
        type: AppTypeEnum.simple
      }),
      MongoApp.create({
        teamId: teamB._id,
        tmbId: memberB._id,
        name: 'Other Team Agent',
        type: AppTypeEnum.simple
      })
    ]);

    // 1. 正常同团队成员：仅保留 teamA 的同团队资源，过滤 teamB 资源。
    const { app: sameTeamApp } = await seedAppWithVersion({
      app: {
        teamId: teamA._id,
        tmbId: memberA._id,
        resourceRefs: undefined,
        modules: [
          makeNode(
            'Same',
            { nodeId: 'a1', pluginId: String(sameTeamAgent._id) },
            FlowNodeTypeEnum.appModule
          ),
          makeNode(
            'Other',
            { nodeId: 'a2', pluginId: String(otherTeamAgent._id) },
            FlowNodeTypeEnum.appModule
          )
        ]
      }
    });
    // 2. app.teamId=teamA 但 app.tmbId=memberB（跨团队所有者）：app.teamId 仍阻断 teamB 资源。
    const { app: crossTeamOwnerApp } = await seedAppWithVersion({
      app: {
        teamId: teamA._id,
        tmbId: memberB._id,
        resourceRefs: undefined,
        modules: [
          makeNode(
            'Other',
            { nodeId: 'b1', pluginId: String(otherTeamAgent._id) },
            FlowNodeTypeEnum.appModule
          )
        ]
      }
    });

    await expect(
      backfillLegacyAppDraftBatch({ apps: [sameTeamApp, crossTeamOwnerApp], upgradeCutoffAt })
    ).resolves.toEqual([]);

    const recoveredSame = await MongoAppVersion.collection.findOne({
      appId: sameTeamApp._id,
      isPublish: false
    });
    expect(recoveredSame?.resources).toEqual([{ type: 'agent', id: String(sameTeamAgent._id) }]);

    const recoveredCross = await MongoAppVersion.collection.findOne({
      appId: crossTeamOwnerApp._id,
      isPublish: false
    });
    expect(recoveredCross?.resources).toEqual([]);
  });

  it.each(['abortSignal', 'unknownTransactionCommitResult'] as const)(
    'never starts queued items and waits for all in-flight transactions to drain before rejecting on %s',
    async (triggerKind) => {
      const seeded = await Promise.all(Array.from({ length: 22 }, () => seedAppWithVersion()));
      const controller = new AbortController();
      const all20InFlight = Promise.withResolvers<void>();
      const triggerFatal = Promise.withResolvers<void>();
      const fatalObserved = Promise.withResolvers<void>();
      const releaseInFlight = Promise.withResolvers<void>();
      const unknownCommitError = Object.assign(new Error('commit outcome unknown'), {
        hasErrorLabel: (label: string) => label === 'UnknownTransactionCommitResult'
      });

      let startedCount = 0;
      let inTxStartedCount = 0;
      let activeInTxCount = 0;
      let drainedCount = 0;

      vi.spyOn(appResourcePermission, 'filterAuthorizedAppResources').mockImplementation(
        async ({ resources }) => {
          startedCount += 1;
          return resources;
        }
      );

      if (triggerKind === 'unknownTransactionCommitResult') {
        const originalSessionRun = sessionRunModule.mongoSessionRun;
        vi.spyOn(sessionRunModule, 'mongoSessionRun').mockImplementation(async (...args) => {
          try {
            return await originalSessionRun(...args);
          } catch (error) {
            if (error === unknownCommitError) {
              fatalObserved.resolve();
            }
            throw error;
          }
        });
      }

      const originalUpdateOne = MongoApp.collection.updateOne.bind(MongoApp.collection);
      vi.spyOn(MongoApp.collection, 'updateOne').mockImplementation(async (...args) => {
        inTxStartedCount += 1;
        const myIndex = inTxStartedCount;
        activeInTxCount += 1;
        try {
          const result = await originalUpdateOne(...args);
          if (inTxStartedCount === 20) {
            all20InFlight.resolve();
          }
          if (triggerKind === 'unknownTransactionCommitResult' && myIndex === 1) {
            await triggerFatal.promise;
            throw unknownCommitError;
          }
          await releaseInFlight.promise;
          return result;
        } finally {
          activeInTxCount -= 1;
          drainedCount += 1;
        }
      });

      let batchSettled = false;
      const batchPromise = backfillLegacyAppDraftBatch({
        apps: seeded.map(({ app }) => app),
        upgradeCutoffAt,
        signal: controller.signal
      });
      const settledTracker = batchPromise.then(
        () => {
          batchSettled = true;
        },
        () => {
          batchSettled = true;
        }
      );

      await all20InFlight.promise;
      if (triggerKind === 'abortSignal') {
        controller.abort(new Error('lease lost in tx'));
      } else {
        triggerFatal.resolve();
        await fatalObserved.promise;
      }

      // 等所有已触发微任务跑完后，确认未排空在途事务前批次不会提前拒绝，且排队项未启动。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(batchSettled).toBe(false);
      expect(activeInTxCount).toBe(triggerKind === 'abortSignal' ? 20 : 19);
      expect(startedCount).toBe(20);

      releaseInFlight.resolve();

      await expect(batchPromise).rejects.toThrow(
        triggerKind === 'abortSignal' ? 'lease lost in tx' : 'commit outcome unknown'
      );
      await settledTracker;

      expect(startedCount).toBe(20);
      expect(activeInTxCount).toBe(0);
      expect(drainedCount).toBe(20);
      expect(
        await MongoAppVersion.countDocuments({
          appId: { $in: seeded.map(({ app }) => app._id) },
          isPublish: false
        })
      ).toBe(0);
    }
  );
});
