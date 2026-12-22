import {
  answerGraph,
  modelInput,
  questionInput,
  startEdge,
  startNode
} from '#fastgpt/app/test/utils/workflowFixture';
import copyHandler from '@/pages/api/core/ai/skill/copy';
import createFolderHandler from '@/pages/api/core/ai/skill/folder/create';
import createHandler from '@/pages/api/core/ai/skill/create';
import publishHandler from '@/pages/api/core/app/version/publish';
import resumeInheritHandler from '@/pages/api/core/ai/skill/resumeInheritPermission';
import updateHandler from '@/pages/api/core/ai/skill/update';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import * as imageController from '@fastgpt/service/common/file/image/controller';
import * as avatarSource from '@fastgpt/service/common/s3/sources/avatar';
import * as skillStorage from '@fastgpt/service/core/ai/skill/package/storage';
import { getFakeUsers } from '@test/datas/users';
import { insertAppDoc } from '@test/utils/appFixture';
import { countAppVersionDocs } from '@test/utils/appVersionFixture';
import {
  createHybridAuthMockExecutor,
  ensureHybridAuthDefaultGroup,
  type HybridAuthOwnerIdentity
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('agentSkill hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  const enableHybridRuntime = async ({
    owner,
    inheritPermission = false,
    skillId,
    versionId,
    avatar = null,
    teamId,
    tmbId,
    name = 'Hybrid Skill',
    type = AgentSkillTypeEnum.skill,
    parentId = null,
    seededImages = [],
    failOnSql,
    app
  }: {
    /** OB-15 后鉴权查询会访问 OceanBase 身份/团队表；传入后复用共享只读鉴权夹具。 */
    owner: HybridAuthOwnerIdentity;
    inheritPermission?: boolean;
    skillId?: string;
    versionId?: string;
    avatar?: string | null;
    teamId?: string;
    tmbId?: string;
    name?: string;
    type?: AgentSkillTypeEnum;
    parentId?: string | null;
    seededImages?: Array<{
      _id: string;
      team_id: string;
      binary: Buffer;
      metadata?: Record<string, unknown> | null;
      create_time?: Date;
      expired_time?: Date | null;
    }>;
    failOnSql?: (sql: string) => Error | undefined;
    /** OB-17 后 authApp 会读取 OceanBase `apps` 表；传入后在 mock 执行器内返回该应用行以抵达事务边界。 */
    app?: {
      _id: string;
      teamId: string;
      tmbId: string;
      name?: string;
      type?: AppTypeEnum;
    };
  }) => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
    const defaultGroup = await ensureHybridAuthDefaultGroup(String(owner.teamId));
    const now = new Date('2026-06-01T00:00:00Z');
    const authMock = createHybridAuthMockExecutor({ owner, defaultGroup });
    type MockTmpDataRow = {
      _id: string;
      data_id: Buffer;
      data: string | null;
      data_is_null: number;
      expire_at: Date;
    };
    type MockImageRow = {
      _id: string;
      team_id: string;
      create_time: Date;
      expired_time: Date | null;
      binary: Buffer;
      metadata: string | null;
      metadata_is_null: number;
    };
    const committedTmpDataById = new Map<string, MockTmpDataRow>();
    const committedTmpDataByDataId = new Map<string, MockTmpDataRow>();
    const committedImagesById = new Map<string, MockImageRow>();
    for (const img of seededImages) {
      const hasMetadata = img.metadata !== undefined && img.metadata !== null;
      committedImagesById.set(img._id, {
        _id: img._id,
        team_id: img.team_id,
        create_time: img.create_time ?? now,
        expired_time: img.expired_time ?? null,
        binary: img.binary,
        metadata: hasMetadata
          ? JSON.stringify(img.metadata)
          : img.metadata === null
            ? 'null'
            : null,
        metadata_is_null: img.metadata === undefined ? 1 : 0
      });
    }
    const committedInsertedSkills: Array<{ _id: string; avatar: string | null }> = [];
    const queries: ReturnType<typeof createMockOceanBaseKysely>['queries'] = [];
    const txLogs: string[][] = [];

    const replaceMap = <K, V>(target: Map<K, V>, source: Map<K, V>) => {
      target.clear();
      for (const [k, v] of source) {
        target.set(k, v);
      }
    };

    const createSqlHandler =
      ({
        tmpDataById,
        tmpDataByDataId,
        imagesById,
        insertedSkills,
        txLog
      }: {
        tmpDataById: Map<string, MockTmpDataRow>;
        tmpDataByDataId: Map<string, MockTmpDataRow>;
        imagesById: Map<string, MockImageRow>;
        insertedSkills: Array<{ _id: string; avatar: string | null }>;
        txLog?: string[];
      }) =>
      async (q: (typeof queries)[number]) => {
        queries.push(q);
        txLog?.push(q.sql);
        const injectedError = failOnSql?.(q.sql);
        if (injectedError) {
          throw injectedError;
        }
        if (q.sql.includes('`tmp_datas`')) {
          const lowerSql = q.sql.trim().toLowerCase();
          if (lowerSql.startsWith('insert into `tmp_datas`')) {
            const id = String(q.parameters[0]);
            const dataIdBuf = Buffer.isBuffer(q.parameters[1])
              ? q.parameters[1]
              : Buffer.from(String(q.parameters[1]), 'utf8');
            const rawData = q.parameters[2];
            const isNull = rawData === null || rawData === undefined;
            const row: MockTmpDataRow = {
              _id: id,
              data_id: dataIdBuf,
              data: isNull
                ? null
                : Buffer.isBuffer(rawData)
                  ? rawData.toString('utf8')
                  : String(rawData),
              data_is_null: isNull ? 1 : 0,
              expire_at: new Date(Date.now() + 300_000)
            };
            tmpDataById.set(id, row);
            tmpDataByDataId.set(dataIdBuf.toString('utf8'), row);
            return { rows: [], numAffectedRows: 1n };
          }
          if (lowerSql.startsWith('update `tmp_datas`')) {
            const id = String(q.parameters[q.parameters.length - 1]);
            const existing = tmpDataById.get(id);
            if (!existing) {
              return { rows: [], numAffectedRows: 0n };
            }
            const rawData = q.parameters[0];
            const isNull = rawData === null || rawData === undefined;
            existing.data = isNull
              ? null
              : Buffer.isBuffer(rawData)
                ? rawData.toString('utf8')
                : String(rawData);
            existing.data_is_null = isNull ? 1 : 0;
            existing.expire_at = new Date(Date.now() + 300_000);
            return { rows: [], numAffectedRows: 1n };
          }
          if (lowerSql.startsWith('delete from `tmp_datas`')) {
            const targetBuf = q.parameters.find((p): p is Buffer => Buffer.isBuffer(p));
            const existing = targetBuf
              ? tmpDataByDataId.get(targetBuf.toString('utf8'))
              : undefined;
            if (!existing) {
              return { rows: [], numAffectedRows: 0n };
            }
            tmpDataByDataId.delete(existing.data_id.toString('utf8'));
            tmpDataById.delete(existing._id);
            return { rows: [], numAffectedRows: 1n };
          }
          if (lowerSql.startsWith('select')) {
            const row = lowerSql.includes('where `_id` = ?')
              ? tmpDataById.get(String(q.parameters[0]))
              : (() => {
                  const targetBuf = q.parameters.find((p): p is Buffer => Buffer.isBuffer(p));
                  return targetBuf ? tmpDataByDataId.get(targetBuf.toString('utf8')) : undefined;
                })();
            return { rows: row ? [row] : [] };
          }
        }
        if (q.sql.includes('`images`')) {
          const lowerSql = q.sql.trim().toLowerCase();
          if (lowerSql.startsWith('select')) {
            const targetId = String(q.parameters[0]);
            const row = imagesById.get(targetId);
            if (!row) {
              return { rows: [] };
            }
            if (lowerSql.includes('`team_id` = ?')) {
              const targetTeamId = String(q.parameters[q.parameters.length - 1]);
              if (row.team_id !== targetTeamId) {
                return { rows: [] };
              }
            }
            return { rows: [{ ...row, __db_now: new Date() }] };
          }
          if (lowerSql.startsWith('insert into `images`')) {
            const id = String(q.parameters[0]);
            const rowTeamId = String(q.parameters[1]);
            const createTime = q.parameters[3] instanceof Date ? q.parameters[3] : new Date();
            const expiredTime = q.parameters[4] instanceof Date ? q.parameters[4] : null;
            const binary = Buffer.isBuffer(q.parameters[5])
              ? q.parameters[5]
              : Buffer.from(String(q.parameters[5]));
            const rawMeta = q.parameters[6];
            const isNull = rawMeta === null || rawMeta === undefined;
            imagesById.set(id, {
              _id: id,
              team_id: rowTeamId,
              create_time: createTime,
              expired_time: expiredTime,
              binary,
              metadata: isNull
                ? null
                : Buffer.isBuffer(rawMeta)
                  ? rawMeta.toString('utf8')
                  : String(rawMeta),
              metadata_is_null: isNull ? 1 : 0
            });
            return { rows: [], numAffectedRows: 1n };
          }
          if (lowerSql.startsWith('delete from `images`')) {
            const deleted = imagesById.delete(String(q.parameters[0])) ? 1n : 0n;
            return { rows: [], numAffectedRows: deleted };
          }
        }
        if (q.sql.startsWith('insert into `agent_skills`')) {
          insertedSkills.push({
            _id: String(q.parameters[0]),
            avatar: typeof q.parameters[6] === 'string' ? q.parameters[6] : null
          });
          return { rows: [], numAffectedRows: 1n };
        }
        if (q.sql.includes('from `agent_skills_versions`')) {
          if (!versionId || !skillId || !tmbId) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                _id: versionId,
                skill_id: skillId,
                tmb_id: tmbId,
                version_name: 'v1',
                storage_key: `agent-skills/${teamId}/${skillId}/v1.zip`,
                runtime_skills_json: '[]',
                import_source_json: null,
                created_at: new Date('2026-06-01T00:00:00Z')
              }
            ]
          };
        }
        if (q.sql.includes('from `agent_skills`')) {
          if (!skillId || !teamId || !tmbId) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                _id: skillId,
                parent_id: parentId,
                type,
                inherit_permission: inheritPermission ? 1 : 0,
                source: AgentSkillSourceEnum.personal,
                name,
                description: '',
                avatar,
                team_id: teamId,
                tmb_id: tmbId,
                create_time: new Date('2026-06-01T00:00:00Z'),
                update_time: new Date('2026-06-01T00:00:00Z'),
                delete_time: null,
                current_version_id: versionId ?? null,
                current_runtime_skills_json: '[]',
                creation_status: 'ready',
                creation_error: null
              }
            ]
          };
        }
        if (q.sql.includes('from `agent_skill_categories`')) {
          return { rows: [] };
        }
        const lowerSql = q.sql.trim().toLowerCase();
        if (lowerSql.startsWith('select') && lowerSql.includes('from `apps`')) {
          if (!app) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                _id: app._id,
                parent_id: null,
                ancestor_ids: null,
                team_id: app.teamId,
                tmb_id: app.tmbId,
                name: app.name ?? 'Hybrid App',
                type: app.type ?? AppTypeEnum.workflow,
                version: 'v2',
                avatar: '/icon/logo.svg',
                intro: '',
                intro_is_null: 0,
                template_id: null,
                update_time: now,
                update_time_is_null: 0,
                create_time: now,
                modules_json: [],
                edges_json: [],
                chat_config_json: {},
                resource_refs_json: null,
                plugin_data_json: null,
                scheduled_trigger_config_json: null,
                scheduled_trigger_next_time: null,
                published_version_id: null,
                inherit_permission: 1,
                favourite: 0,
                quick: 0,
                is_pinned: 0,
                pinned_at: null,
                default_permission: null,
                inited: 1,
                delete_time: null
              }
            ]
          };
        }
        if (lowerSql.startsWith('select') && lowerSql.includes('from `app_versions`')) {
          return { rows: [] };
        }
        if (
          lowerSql.startsWith('select') &&
          (lowerSql.includes('from `team_members`') ||
            lowerSql.includes('from `teams`') ||
            lowerSql.includes('from `users`') ||
            lowerSql.includes('from `resource_permissions`') ||
            lowerSql.includes('from `account_cancellation`') ||
            lowerSql.includes('from `team_group_members`') ||
            lowerSql.includes('from `team_member_groups`') ||
            lowerSql.includes('from `team_org_members`'))
        ) {
          return authMock.db.executeQuery(q);
        }
        return { rows: [], numAffectedRows: 1n };
      };

    // 非事务执行器直接读写 committed stores 且不记入 txLogs，精确镜像真实 runtime 的 nativeTx 分支。
    const { db: nonTxDb } = createMockOceanBaseKysely(
      createSqlHandler({
        tmpDataById: committedTmpDataById,
        tmpDataByDataId: committedTmpDataByDataId,
        imagesById: committedImagesById,
        insertedSkills: committedInsertedSkills
      })
    );

    const obTxSpy = vi.fn(async ({ execute }) => {
      const txTmpDataById = new Map(
        Array.from(committedTmpDataById.entries()).map(([key, row]) => [key, { ...row }])
      );
      // 让 txTmpDataByDataId 与 txTmpDataById 共享克隆后的行对象，确保同事务内的 update 立即可见。
      const txTmpDataByDataId = new Map<string, MockTmpDataRow>();
      for (const row of txTmpDataById.values()) {
        txTmpDataByDataId.set(row.data_id.toString('utf8'), row);
      }
      const txImagesById = new Map(committedImagesById);
      const txInsertedSkills = [...committedInsertedSkills];
      const log: string[] = [];
      txLogs.push(log);
      const { db: txDb } = createMockOceanBaseKysely(
        createSqlHandler({
          tmpDataById: txTmpDataById,
          tmpDataByDataId: txTmpDataByDataId,
          imagesById: txImagesById,
          insertedSkills: txInsertedSkills,
          txLog: log
        })
      );
      const result = await execute(txDb);
      // 仅在事务成功提交时合并暂存状态；抛错直接丢弃暂存状态，使误走 nonTxDb 的写入真实泄漏。
      replaceMap(committedTmpDataById, txTmpDataById);
      replaceMap(committedTmpDataByDataId, txTmpDataByDataId);
      replaceMap(committedImagesById, txImagesById);
      committedInsertedSkills.length = 0;
      committedInsertedSkills.push(...txInsertedSkills);
      return result;
    });
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        nativeTx !== undefined ? (nativeTx as typeof nonTxDb) : nonTxDb,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');
    return {
      queries,
      obTxSpy,
      txLogs,
      imagesById: committedImagesById,
      insertedSkills: committedInsertedSkills
    };
  };

  it('saves and publishes without skills on OceanBase in hybrid mode, while keeping pure Mongo green', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'No Skill Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const appId = String(app._id);
    const beforeMongoVersions = await countAppVersionDocs({ appId: app._id });

    const { txLogs, queries, obTxSpy } = await enableHybridRuntime({
      owner,
      app: { _id: appId, teamId: String(owner.teamId), tmbId: String(owner.tmbId), name: app.name }
    });

    // OB-19 后 saveTxRepos 中的 App/AppVersion/Dataset 均已支持 OceanBase，无技能保存直接走 OB 事务。
    const saveRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [],
        edges: [],
        autoSave: true,
        isPublish: false
      }
    });
    expect(saveRes.code, JSON.stringify(saveRes)).toBe(200);
    const saveTxCount = obTxSpy.mock.calls.length;
    expect(saveTxCount).toBeGreaterThan(0);
    expect(
      txLogs.some((log) =>
        log.some(
          (s) => !s.trimStart().toLowerCase().startsWith('select') && !s.includes('`tmp_datas`')
        )
      )
    ).toBe(true);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(beforeMongoVersions);

    // App/AppVersion/Dataset/AIModel 仓储均已适配 OceanBase，正式发布直接走 OB 事务。
    const publishQueryStart = queries.length;
    const publishTxLogStart = txLogs.length;
    const publishRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        ...answerGraph(),
        isPublish: true,
        versionName: 'v1'
      }
    });
    expect(publishRes.code, JSON.stringify(publishRes)).toBe(200);
    expect(obTxSpy.mock.calls.length).toBeGreaterThan(saveTxCount);
    expect(
      txLogs
        .slice(publishTxLogStart)
        .some((log) =>
          log.some(
            (s) => !s.trimStart().toLowerCase().startsWith('select') && !s.includes('`tmp_datas`')
          )
        )
    ).toBe(true);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(beforeMongoVersions);
    expect(
      queries
        .slice(publishQueryStart)
        .some((q) => q.sql.toLowerCase().includes('insert into `app_versions`'))
    ).toBe(true);
    expect(
      queries.slice(publishQueryStart).some((q) => q.sql.toLowerCase().includes('update `apps`'))
    ).toBe(true);

    // 恢复纯 Mongo 运行时后，无技能应用的保存与正式发布均保持正常成功。
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });

    const mongoSaveRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [],
        edges: [],
        autoSave: true,
        isPublish: false
      }
    });
    expect(mongoSaveRes.code, JSON.stringify(mongoSaveRes)).toBe(200);

    const mongoPublishRes = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        ...answerGraph(),
        isPublish: true,
        versionName: 'v1'
      }
    });
    expect(mongoPublishRes.code, JSON.stringify(mongoPublishRes)).toBe(200);
  });

  it('publishes a workflow referencing skills directly on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await insertAppDoc({
      name: 'Skill Ref Hybrid App',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const appId = String(app._id);
    const beforeMongoVersions = await countAppVersionDocs({ appId: app._id });
    const skillId = createEntityId();
    const { txLogs, obTxSpy } = await enableHybridRuntime({
      owner,
      skillId,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      app: { _id: appId, teamId: String(owner.teamId), tmbId: String(owner.tmbId), name: app.name }
    });

    const publishTxLogStart = txLogs.length;
    const res = await Call(publishHandler, {
      auth: owner,
      query: { appId },
      body: {
        nodes: [
          startNode,
          {
            nodeId: 'agent-1',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            inputs: [
              {
                key: NodeInputKeyEnum.skills,
                label: 'Skills',
                renderTypeList: [FlowNodeInputTypeEnum.selectSkill],
                value: [{ skillId }]
              },
              {
                key: NodeInputKeyEnum.useAgentSandbox,
                label: 'Use Sandbox',
                renderTypeList: [FlowNodeInputTypeEnum.switch],
                value: true
              },
              questionInput(NodeInputKeyEnum.userChatInput),
              modelInput()
            ],
            outputs: []
          }
        ],
        edges: [startEdge('agent-1')],
        isPublish: true,
        versionName: 'v1'
      }
    });

    expect(res.code, String(res.error)).toBe(200);
    expect(obTxSpy.mock.calls.length).toBeGreaterThan(0);
    expect(
      txLogs
        .slice(publishTxLogStart)
        .some((log) =>
          log.some(
            (s) => !s.trimStart().toLowerCase().startsWith('select') && !s.includes('`tmp_datas`')
          )
        )
    ).toBe(true);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(beforeMongoVersions);
  });

  it('creates a skill and a skill folder directly on OceanBase without commit-only timeoutScope in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const { obTxSpy, queries } = await enableHybridRuntime({ owner });

    const res = await Call(createHandler, {
      auth: owner,
      body: {
        name: 'Hybrid Create Skill',
        description: ''
      }
    });

    expect(res.code, JSON.stringify(res)).toBe(200);
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(true);
    expect(queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))).toBe(true);

    const folderMock = await enableHybridRuntime({ owner });
    const folderRes = await Call(createFolderHandler, {
      auth: owner,
      body: {
        name: 'Hybrid Create Folder',
        description: ''
      }
    });

    expect(folderRes.code, JSON.stringify(folderRes)).toBe(200);
    expect(folderMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(folderMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(folderMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(
      true
    );
    expect(
      folderMock.queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))
    ).toBe(true);
  });

  it('copies skills with no, S3, and legacy avatars in the same OceanBase transaction and rolls back on failure', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const skillId = createEntityId();
    const versionId = createEntityId();

    const copyPackageSpy = vi
      .spyOn(skillStorage, 'copySkillPackage')
      .mockResolvedValue({ key: `agent-skills/${teamId}/copied/v1.zip` });
    const removePkgTtlSpy = vi
      .spyOn(skillStorage, 'removeSkillPackageTTL')
      .mockResolvedValue(undefined);
    const prepareAvatarSpy = vi
      .spyOn(imageController, 'prepareS3AvatarCopy')
      .mockImplementation(async ({ imageUrl }) => imageUrl);
    const refreshAvatarSpy = vi
      .spyOn(avatarSource.S3AvatarSource.prototype, 'refreshAvatar')
      .mockResolvedValue(undefined);
    vi.spyOn(avatarSource, 'getS3AvatarSource').mockReturnValue(
      avatarSource.S3AvatarSource.prototype
    );

    for (const avatar of [null, '/api/system/img/avatar/team/my-avatar.png']) {
      copyPackageSpy.mockClear();
      prepareAvatarSpy.mockClear();
      removePkgTtlSpy.mockClear();
      refreshAvatarSpy.mockClear();
      const okMock = await enableHybridRuntime({
        owner,
        skillId,
        versionId,
        avatar,
        teamId,
        tmbId,
        inheritPermission: false
      });
      const res = await Call(copyHandler, {
        auth: owner,
        body: { skillId }
      });
      expect(res.code, JSON.stringify(res)).toBe(200);
      expect(copyPackageSpy).toHaveBeenCalledTimes(1);
      expect(prepareAvatarSpy).toHaveBeenCalledTimes(1);
      expect(okMock.obTxSpy).toHaveBeenCalledTimes(1);
      expect(okMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
      expect(okMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills`'))).toBe(true);
      expect(
        okMock.queries.some((q) => q.sql.startsWith('insert into `agent_skills_versions`'))
      ).toBe(true);
      expect(
        okMock.queries.some((q) => q.sql.startsWith('insert into `resource_permissions`'))
      ).toBe(true);
    }

    copyPackageSpy.mockClear();
    prepareAvatarSpy.mockClear();
    const legacyAvatarId = createEntityId();
    const legacyBinary = Buffer.from([137, 80, 78, 71]);
    const legacyMock = await enableHybridRuntime({
      owner,
      skillId,
      versionId,
      avatar: `/api/system/img/${legacyAvatarId}.png`,
      teamId,
      tmbId,
      inheritPermission: false,
      seededImages: [
        {
          _id: legacyAvatarId,
          team_id: teamId,
          binary: legacyBinary,
          metadata: { mime: 'image/png' }
        }
      ]
    });
    const legacyRes = await Call(copyHandler, {
      auth: owner,
      body: { skillId }
    });
    expect(legacyRes.code, JSON.stringify(legacyRes)).toBe(200);
    expect(copyPackageSpy).toHaveBeenCalledTimes(1);
    expect(prepareAvatarSpy).toHaveBeenCalledTimes(1);
    expect(legacyMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(legacyMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    const copyTxLog = legacyMock.txLogs[0] ?? [];
    expect(copyTxLog.some((s) => s.includes('from `images`'))).toBe(true);
    expect(copyTxLog.some((s) => s.startsWith('insert into `images`'))).toBe(true);
    expect(copyTxLog.some((s) => s.startsWith('insert into `agent_skills`'))).toBe(true);
    expect(copyTxLog.some((s) => s.startsWith('insert into `agent_skills_versions`'))).toBe(true);
    expect(copyTxLog.some((s) => s.startsWith('insert into `resource_permissions`'))).toBe(true);
    expect(legacyMock.imagesById.size).toBe(2);
    const copiedImageId = [...legacyMock.imagesById.keys()].find((id) => id !== legacyAvatarId);
    expect(copiedImageId).toBeDefined();
    expect(legacyMock.imagesById.get(copiedImageId!)?.binary.equals(legacyBinary)).toBe(true);

    // 事务后续步骤失败时，同事务内复制的图片与技能记录必须一并回滚
    const rollbackMock = await enableHybridRuntime({
      owner,
      skillId,
      versionId,
      avatar: `/api/system/img/${legacyAvatarId}.png`,
      teamId,
      tmbId,
      inheritPermission: false,
      seededImages: [
        {
          _id: legacyAvatarId,
          team_id: teamId,
          binary: legacyBinary,
          metadata: { mime: 'image/png' }
        }
      ],
      failOnSql: (sqlText) =>
        sqlText.startsWith('insert into `agent_skills_versions`')
          ? new Error('simulated version insert failure')
          : undefined
    });
    const rollbackRes = await Call(copyHandler, {
      auth: owner,
      body: { skillId }
    });
    expect(rollbackRes.code).not.toBe(200);
    expect(rollbackMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(rollbackMock.imagesById.size).toBe(1);
    expect(rollbackMock.imagesById.has(legacyAvatarId)).toBe(true);
    expect(rollbackMock.insertedSkills).toHaveLength(0);
  });

  it('moves non-inheriting and inheriting skills directly on OceanBase without commit-only timeoutScope in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const independentSkillId = createEntityId();
    const inheritingSkillId = createEntityId();

    const nonInheritMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const nonInheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, parentId: null }
    });
    expect(nonInheritRes.code, JSON.stringify(nonInheritRes)).toBe(200);
    expect(nonInheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(nonInheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      nonInheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);

    const inheritMock = await enableHybridRuntime({
      owner,
      skillId: inheritingSkillId,
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: inheritingSkillId, parentId: null }
    });
    expect(inheritRes.code, JSON.stringify(inheritRes)).toBe(200);
    expect(inheritMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(inheritMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      inheritMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);
  });

  it('handles rename-only, move+rename, move+avatar, and inheriting move+avatar on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const independentSkillId = createEntityId();
    const inheritingSkillId = createEntityId();

    const renameMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const renameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, name: 'Renamed On OB' }
    });
    expect(renameRes.code, JSON.stringify(renameRes)).toBe(200);
    expect(renameMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(
      renameMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `update_time`'))
    ).toBe(true);

    const moveRenameMock = await enableHybridRuntime({
      owner,
      skillId: independentSkillId,
      teamId,
      tmbId,
      inheritPermission: false
    });
    const moveRenameRes = await Call(updateHandler, {
      auth: owner,
      body: { skillId: independentSkillId, parentId: null, name: 'Moved And Renamed' }
    });
    expect(moveRenameRes.code, JSON.stringify(moveRenameRes)).toBe(200);
    expect(moveRenameMock.obTxSpy).toHaveBeenCalledTimes(2);
    expect(
      moveRenameMock.queries.some((q) => q.sql.startsWith('update `agent_skills` set `parent_id`'))
    ).toBe(true);
    expect(
      moveRenameMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `update_time`')
      )
    ).toBe(true);

    for (const avatar of ['/api/system/img/avatar/new.png', '']) {
      const moveAvatarMock = await enableHybridRuntime({
        owner,
        skillId: independentSkillId,
        teamId,
        tmbId,
        inheritPermission: false
      });
      const moveAvatarRes = await Call(updateHandler, {
        auth: owner,
        body: {
          skillId: independentSkillId,
          parentId: null,
          name: 'Moved With Avatar',
          avatar
        }
      });
      expect(moveAvatarRes.code, JSON.stringify(moveAvatarRes)).toBe(200);
      expect(moveAvatarMock.obTxSpy).toHaveBeenCalledTimes(2);
      expect(
        moveAvatarMock.queries.some((q) =>
          q.sql.startsWith('update `agent_skills` set `parent_id`')
        )
      ).toBe(true);
      expect(
        moveAvatarMock.queries.some((q) =>
          q.sql.startsWith('update `agent_skills` set `update_time`')
        )
      ).toBe(true);
    }

    const inheritAvatarMock = await enableHybridRuntime({
      owner,
      skillId: inheritingSkillId,
      teamId,
      tmbId,
      inheritPermission: true
    });
    const inheritAvatarRes = await Call(updateHandler, {
      auth: owner,
      body: {
        skillId: inheritingSkillId,
        parentId: null,
        name: 'Moved With Avatar',
        avatar: '/api/system/img/avatar/new.png'
      }
    });
    expect(inheritAvatarRes.code, JSON.stringify(inheritAvatarRes)).toBe(200);
    expect(inheritAvatarMock.obTxSpy).toHaveBeenCalledTimes(2);
    expect(inheritAvatarMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty(
      'timeoutScope',
      'commit'
    );
    expect(
      inheritAvatarMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `parent_id`')
      )
    ).toBe(true);
    expect(
      inheritAvatarMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `update_time`')
      )
    ).toBe(true);
  });

  it('runs non-root and root resumeInheritPermission on OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(0);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const parentId = createEntityId();
    const childId = createEntityId();

    const childMock = await enableHybridRuntime({
      owner,
      skillId: childId,
      teamId,
      tmbId,
      parentId,
      inheritPermission: false
    });
    const childRes = await Call(resumeInheritHandler, {
      auth: owner,
      query: { skillId: childId }
    });
    expect(childRes.code, JSON.stringify(childRes)).toBe(200);
    expect(childMock.obTxSpy).toHaveBeenCalledTimes(1);
    expect(childMock.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(
      childMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `inherit_permission`')
      )
    ).toBe(true);

    const rootMock = await enableHybridRuntime({
      owner,
      skillId: childId,
      teamId,
      tmbId,
      parentId: null,
      inheritPermission: false
    });
    const rootRes = await Call(resumeInheritHandler, {
      auth: owner,
      query: { skillId: childId }
    });
    expect(rootRes.code, JSON.stringify(rootRes)).toBe(200);
    expect(
      rootMock.queries.some((q) =>
        q.sql.startsWith('update `agent_skills` set `inherit_permission`')
      )
    ).toBe(true);
  });
});
