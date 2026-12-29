import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import { unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';
import type { DbDialect, DbSession } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  deleteAgentSkillDocs,
  findAgentSkillById,
  insertAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import { clearChatCollection, countChatDocs, insertChatDoc } from '@test/utils/chatFixture';
import {
  clearChatItemCollection,
  countChatItemDocs,
  insertChatItemDoc
} from '@test/utils/chatItemFixture';
import {
  clearChatItemResponseCollection,
  countChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import {
  deleteResourcePermissionDocs,
  findResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import { connectionMongo, Types } from '../../../../common/mongo';
import { configureDalRuntime } from '../../../../common/db/dalRuntime';
import * as s3AvatarSource from '../../../../common/s3/sources/avatar';
import * as s3ChatSource from '../../../../common/s3/sources/chat/index';
import * as s3LifecycleDispatcher from '../../../../common/s3/lifecycle/dispatcher';
import { getSkillPackagePrefix } from '../../../../common/s3/sources/skill';
import { buildToolOutputSpillPrefix } from '../../../../common/s3/sources/toolOutputSpill';
import { deleteChatResourcesBySource } from '../../../../core/chat/delete';
import { chatCheckpointService } from '../../../../core/workflow/checkpoint/service';
import * as sandboxSourceCleanup from '../../../../core/ai/sandbox/interface/resource/sourceCleanup';
import {
  agentSkillDeleteProcessor,
  deleteTeamAllSkills
} from '../../../../core/ai/skill/delete/processor';
import { completePendingSkillCreation } from '../../../../core/ai/skill/manage/creation';
import { importSkill } from '../../../../core/ai/skill/manage/import';
import * as skillStorage from '../../../../core/ai/skill/package/storage';

describe('agentSkill hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('executes deleteTeamAllSkills directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 0n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    await expect(deleteTeamAllSkills(teamId)).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('from `agent_skills`'))).toBe(true);
  });

  it('executes completePendingSkillCreation directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const skillId = createEntityId();
    const storageKey = `agent-skills/${teamId}/${skillId}/init.tar.zst`;

    vi.spyOn(skillStorage, 'uploadSkillPackage').mockResolvedValue({ key: storageKey });
    vi.spyOn(skillStorage, 'removeSkillPackageTTL').mockResolvedValue(undefined);

    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return {
          rows: [
            {
              _id: skillId,
              parent_id: null,
              type: AgentSkillTypeEnum.skill,
              inherit_permission: 1,
              source: AgentSkillSourceEnum.personal,
              name: 'Pending Hybrid Skill',
              description: '',
              avatar: null,
              team_id: teamId,
              tmb_id: tmbId,
              create_time: new Date('2026-06-01T00:00:00Z'),
              update_time: new Date('2026-06-01T00:00:00Z'),
              delete_time: null,
              current_version_id: null,
              current_runtime_skills_json: '[]',
              creation_status: AgentSkillCreationStatusEnum.creating,
              creation_error: null
            }
          ]
        };
      }
      if (query.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    await expect(completePendingSkillCreation({ teamId, tmbId, skillId })).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills_versions`'))).toBe(true);
    expect(skillStorage.removeSkillPackageTTL).toHaveBeenCalledTimes(1);
  });

  it('executes importSkill directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const storageKey = `agent-skills/${teamId}/import.zip`;

    vi.spyOn(skillStorage, 'uploadSkillPackageStream').mockResolvedValue({ key: storageKey });
    vi.spyOn(skillStorage, 'removeSkillPackageTTL').mockResolvedValue(undefined);

    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `team_members`')) {
        return { rows: [{ _id: tmbId }] };
      }
      if (query.sql.includes('from `agent_skills`')) {
        return { rows: [] };
      }
      if (query.sql.includes('from `agent_skill_categories`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    const skillId = await importSkill({
      skill: {
        name: 'Imported Hybrid Skill',
        description: 'desc',
        category: []
      },
      teamId,
      tmbId,
      packageStream: Readable.from(Buffer.from('zip-bytes'))
    });

    expect(skillId).toMatch(/^[a-f0-9]{24}$/);
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills`'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('insert into `agent_skills_versions`'))).toBe(true);
    expect(skillStorage.removeSkillPackageTTL).toHaveBeenCalledTimes(1);
  });

  const configureHybridRuntime = async (
    handler: Parameters<typeof createMockOceanBaseKysely>[0]
  ) => {
    const { db, queries } = createMockOceanBaseKysely(handler);
    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        nativeTx !== undefined ? (nativeTx as MockOceanBaseExecutor) : db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });
    return { queries, obTxSpy };
  };

  const seedSkillChatInMongo = async ({
    teamId,
    tmbId,
    skillId
  }: {
    teamId: string;
    tmbId: string;
    skillId: string;
  }) => {
    const chatId = getNanoid();
    const subSessionId = createEntityId();
    const targetAppId = createEntityId();
    const sourceType = ChatSourceTypeEnum.skillEdit;

    await insertChatDoc({
      sourceType,
      teamId,
      tmbId,
      appId: skillId,
      chatId,
      source: ChatSourceEnum.online,
      title: `skill-chat-${chatId}`
    });
    await insertChatItemDoc({
      sourceType,
      teamId,
      tmbId,
      appId: skillId,
      chatId,
      dataId: 'skill-msg-1',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'skill answer' } }]
    });
    await insertChatItemResponseDocs([
      {
        sourceType,
        teamId,
        appId: skillId,
        chatId,
        chatItemDataId: 'skill-msg-1',
        data: { nodeId: 'node-1' }
      }
    ]);
    await injectRepo(ChatSubagentItemRepoToken).insertRun({
      run: {
        teamId,
        subSessionId,
        targetAppId,
        rootSourceType: sourceType,
        rootSourceId: skillId,
        rootChatId: chatId,
        rootChatItemDataId: 'skill-msg-1',
        runSeq: 1,
        status: 'completed',
        input: [{ text: { content: 'sub input' } }],
        steps: [{ text: { content: 'sub answer' } }]
      }
    });
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType,
      sourceId: skillId,
      chatId,
      aiChatItemDataId: 'skill-msg-1',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-skill-1',
          scopePath: 'root',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: 'Choose', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

    return { chatId, subSessionId };
  };

  const readSkillChatCountsInMongo = async ({
    teamId,
    skillId,
    chatId,
    subSessionId
  }: {
    teamId: string;
    skillId: string;
    chatId: string;
    subSessionId: string;
  }) => {
    const sourceType = ChatSourceTypeEnum.skillEdit;
    const [chats, chatItems, chatItemResponses, subagentRuns, checkpoint] = await Promise.all([
      countChatDocs({ appId: skillId, sourceType }),
      countChatItemDocs({ appId: skillId, sourceType }),
      countChatItemResponseDocs({ appId: skillId, sourceType }),
      injectRepo(ChatSubagentItemRepoToken).findRunsBySubSession({
        teamId,
        rootSourceType: sourceType,
        rootSourceId: skillId,
        rootChatId: chatId,
        subSessionId
      }),
      chatCheckpointService.findByChat({ sourceType, sourceId: skillId, chatId })
    ]);
    return {
      chats,
      chatItems,
      chatItemResponses,
      subagentRuns: subagentRuns.length,
      hasCheckpoint: checkpoint !== null
    };
  };

  type MockOceanBaseExecutor = ReturnType<typeof createMockOceanBaseKysely>['db'];

  const CHAT_OCEANBASE_TABLE_SPECS = [
    { token: ChatRepoToken, table: 'chats', sourceTypeCol: 'source_type', sourceIdCol: 'app_id' },
    {
      token: ChatItemRepoToken,
      table: 'chatitems',
      sourceTypeCol: 'source_type',
      sourceIdCol: 'app_id'
    },
    {
      token: ChatItemResponseRepoToken,
      table: 'chat_item_responses',
      sourceTypeCol: 'source_type',
      sourceIdCol: 'app_id'
    },
    {
      token: ChatSubagentItemRepoToken,
      table: 'chat_subagent_items',
      sourceTypeCol: 'root_source_type',
      sourceIdCol: 'root_source_id'
    },
    {
      token: ChatCheckpointRepoToken,
      table: 'chat_checkpoints',
      sourceTypeCol: 'source_type',
      sourceIdCol: 'source_id'
    }
  ] as const satisfies ReadonlyArray<{
    token: {
      supportsDialect: (dialect: DbDialect) => boolean;
      resolveFactory: (dialect: DbDialect) => (runtime: DbRuntime) => object;
    };
    table:
      | 'chats'
      | 'chatitems'
      | 'chat_item_responses'
      | 'chat_subagent_items'
      | 'chat_checkpoints';
    sourceTypeCol: 'source_type' | 'root_source_type';
    sourceIdCol: 'app_id' | 'root_source_id' | 'source_id';
  }>;

  type ChatOceanBaseTableSpec = (typeof CHAT_OCEANBASE_TABLE_SPECS)[number];
  type ChatOceanBaseTableName = ChatOceanBaseTableSpec['table'];

  const mockChatTokensMongoOnly = () => {
    for (const spec of CHAT_OCEANBASE_TABLE_SPECS) {
      vi.spyOn(spec.token, 'supportsDialect').mockImplementation(
        (dialect: DbDialect) => dialect !== 'oceanbase'
      );
    }
  };

  const spyChatTokenOceanBaseCapability = (spec: ChatOceanBaseTableSpec) => {
    const token = spec.token as {
      supportsDialect: (dialect: DbDialect) => boolean;
      resolveFactory: (dialect: DbDialect) => (runtime: DbRuntime) => object;
    };
    if (token.supportsDialect('oceanbase')) {
      return;
    }
    const originalResolveFactory = token.resolveFactory.bind(token);
    vi.spyOn(token, 'supportsDialect').mockReturnValue(true);
    vi.spyOn(token, 'resolveFactory').mockImplementation((dialect: DbDialect) => {
      if (dialect !== 'oceanbase') {
        return originalResolveFactory(dialect);
      }
      return (runtime: DbRuntime) => ({
        deleteBySource: async ({
          sourceType,
          sourceId,
          limit,
          tx
        }: {
          sourceType: ChatSourceTypeEnum;
          sourceId: string;
          limit?: number;
          tx?: DbSession;
        }): Promise<number> => {
          const executor = (unwrapNativeDbSession<MockOceanBaseExecutor>(tx, {
            dialect: 'oceanbase',
            datasource: 'main'
          }) ??
            runtime.getOceanBaseExecutorResolver()({
              datasource: 'main'
            })) as MockOceanBaseExecutor;
          const rows = await executor
            .selectFrom(spec.table)
            .select('_id')
            .where(spec.sourceTypeCol, '=', sourceType)
            .where(spec.sourceIdCol, '=', sourceId)
            .limit(limit ?? 2000)
            .execute();
          if (rows.length === 0) {
            return 0;
          }
          const res = await executor
            .deleteFrom(spec.table)
            .where(
              '_id',
              'in',
              rows.map((row) => String(row._id))
            )
            .where(spec.sourceTypeCol, '=', sourceType)
            .where(spec.sourceIdCol, '=', sourceId)
            .executeTakeFirst();
          return Number(res.numDeletedRows ?? 0n);
        }
      });
    });
  };

  const enableOceanBaseChatCapabilityIfMissing = () => {
    for (const spec of CHAT_OCEANBASE_TABLE_SPECS) {
      spyChatTokenOceanBaseCapability(spec);
    }
  };

  const configureOceanBaseSkillAndChatRuntime = async ({
    skillId,
    avatar,
    populated
  }: {
    skillId: string;
    avatar: string | null;
    populated: boolean;
  }) => {
    const obChatTables: Record<ChatOceanBaseTableName, Set<string>> = {
      chats: new Set(populated ? [createEntityId()] : []),
      chatitems: new Set(populated ? [createEntityId()] : []),
      chat_item_responses: new Set(populated ? [createEntityId()] : []),
      chat_subagent_items: new Set(populated ? [createEntityId()] : []),
      chat_checkpoints: new Set(populated ? [createEntityId()] : [])
    };
    const counts = {
      agentSkills: 1,
      agentSkillsVersions: 1,
      resourcePermissions: 1
    };
    const insertedS3Ttls: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const deleteChatSqlRegex =
      /^\s*delete\s+from\s+`(chats|chatitems|chat_item_responses|chat_subagent_items|chat_checkpoints)`/i;
    const selectChatSqlRegex =
      /^\s*select\b[\s\S]*\bfrom\s+`(chats|chatitems|chat_item_responses|chat_subagent_items|chat_checkpoints)`/i;

    const { queries, obTxSpy } = await configureHybridRuntime((q) => {
      const normalizedSql = q.sql.toLowerCase();

      const deleteChatMatch = deleteChatSqlRegex.exec(q.sql);
      if (deleteChatMatch) {
        const table = deleteChatMatch[1].toLowerCase() as ChatOceanBaseTableName;
        expect(q.parameters).toContain(ChatSourceTypeEnum.skillEdit);
        expect(q.parameters).toContain(skillId);
        const rows = obChatTables[table];
        const matchedIds = q.parameters.filter(
          (param): param is string => typeof param === 'string' && rows.has(param)
        );
        const deleted = matchedIds.length > 0 ? matchedIds.length : rows.size;
        if (matchedIds.length > 0) {
          for (const id of matchedIds) {
            rows.delete(id);
          }
        } else {
          rows.clear();
        }
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }

      const selectChatMatch = selectChatSqlRegex.exec(q.sql);
      if (selectChatMatch) {
        const table = selectChatMatch[1].toLowerCase() as ChatOceanBaseTableName;
        expect(q.parameters).toContain(ChatSourceTypeEnum.skillEdit);
        expect(q.parameters).toContain(skillId);
        return { rows: [...obChatTables[table]].map((_id) => ({ _id })) };
      }

      if (normalizedSql.includes('from `s3_ttls`')) {
        return { rows: [] };
      }
      if (normalizedSql.includes('update `s3_ttls`')) {
        return { rows: [], numAffectedRows: 0n };
      }
      if (normalizedSql.includes('insert into `s3_ttls`')) {
        insertedS3Ttls.push({ sql: q.sql, parameters: q.parameters });
        return { rows: [], numAffectedRows: 1n };
      }

      if (normalizedSql.includes('delete from `agent_skills_versions`')) {
        const deleted = counts.agentSkillsVersions;
        counts.agentSkillsVersions = 0;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (normalizedSql.includes('delete from `resource_permissions`')) {
        const deleted = counts.resourcePermissions;
        counts.resourcePermissions = 0;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (normalizedSql.includes('delete from `agent_skills`')) {
        const deleted = counts.agentSkills;
        counts.agentSkills = 0;
        return { rows: [], numAffectedRows: BigInt(deleted) };
      }
      if (normalizedSql.includes('from `agent_skills`')) {
        if (counts.agentSkills === 0) {
          return { rows: [] };
        }
        if (normalizedSql.includes('where `_id` = ?')) {
          return {
            rows: [
              {
                _id: skillId,
                parent_id: null,
                type: AgentSkillTypeEnum.skill,
                avatar
              }
            ]
          };
        }
        if (normalizedSql.includes('`delete_time` is not null')) {
          return { rows: [{ _id: skillId }] };
        }
        if (normalizedSql.includes('for update')) {
          return { rows: [{ _id: skillId }] };
        }
        return { rows: [] };
      }

      return { rows: [], numAffectedRows: 1n };
    });

    const getChatCounts = () => ({
      chats: obChatTables.chats.size,
      chatitems: obChatTables.chatitems.size,
      chat_item_responses: obChatTables.chat_item_responses.size,
      chat_subagent_items: obChatTables.chat_subagent_items.size,
      chat_checkpoints: obChatTables.chat_checkpoints.size
    });

    return { queries, obTxSpy, insertedS3Ttls, counts, getChatCounts };
  };

  const cleanupSkillChatInMongo = async (skillId: string) => {
    const sourceType = ChatSourceTypeEnum.skillEdit;
    await Promise.all([
      clearChatCollection({ appId: skillId }),
      clearChatItemCollection({ appId: skillId }),
      clearChatItemResponseCollection({ appId: skillId }),
      injectRepo(ChatSubagentItemRepoToken).deleteBySource({
        sourceType,
        sourceId: skillId,
        limit: 100
      }),
      chatCheckpointService.deleteBySource({
        sourceType,
        sourceId: skillId,
        limit: 100
      })
    ]);
  };

  it('deletes folder skills with no, S3, and legacy avatars in the same OceanBase transaction and rolls back on failure', async () => {
    const deleteSandboxesSpy = vi
      .spyOn(sandboxSourceCleanup, 'deleteSkillEditSandboxes')
      .mockResolvedValue(undefined);
    const realAvatarSource = new s3AvatarSource.S3AvatarSource();
    vi.spyOn(s3AvatarSource, 'getS3AvatarSource').mockReturnValue(realAvatarSource);

    const runFolderCase = async (
      avatar: string | null,
      options?: { legacyAvatarId?: string; failOnSql?: (sql: string) => Error | undefined }
    ) => {
      const teamId = createEntityId();
      const skillId = createEntityId();
      const committedImagesById = new Set<string>(
        options?.legacyAvatarId ? [options.legacyAvatarId] : []
      );
      const txLogs: string[][] = [];
      const queries: ReturnType<typeof createMockOceanBaseKysely>['queries'] = [];
      deleteSandboxesSpy.mockClear();
      const createSqlHandler =
        ({ imagesStore, txLog }: { imagesStore: Set<string>; txLog?: string[] }) =>
        (q: (typeof queries)[number]) => {
          queries.push(q);
          txLog?.push(q.sql);
          const injectedError = options?.failOnSql?.(q.sql);
          if (injectedError) {
            throw injectedError;
          }
          if (q.sql.includes('delete from `images`')) {
            const targetId = String(q.parameters[0]);
            const deleted = imagesStore.delete(targetId) ? 1n : 0n;
            return { rows: [], numAffectedRows: deleted };
          }
          if (q.sql.includes('from `agent_skills`')) {
            if (q.sql.includes('where `_id` = ?')) {
              return {
                rows: [
                  {
                    _id: skillId,
                    parent_id: null,
                    type: AgentSkillTypeEnum.folder,
                    avatar
                  }
                ]
              };
            }
            if (q.sql.includes('`delete_time` is not null')) {
              return { rows: [{ _id: skillId }] };
            }
            if (q.sql.toLowerCase().includes('for update')) {
              return { rows: [{ _id: skillId }] };
            }
            return { rows: [] };
          }
          return { rows: [], numAffectedRows: 1n };
        };
      // 非事务执行器直接读写 committedImagesById 且不记入 txLogs，精确镜像真实 runtime 的 nativeTx 分支。
      const { obTxSpy } = await configureHybridRuntime(
        createSqlHandler({ imagesStore: committedImagesById })
      );
      const wrappedObTxSpy = vi.fn(async ({ execute }) => {
        const txImages = new Set(committedImagesById);
        const log: string[] = [];
        txLogs.push(log);
        const { db: txDb } = createMockOceanBaseKysely(
          createSqlHandler({ imagesStore: txImages, txLog: log })
        );
        const result = await execute(txDb);
        // 仅在事务成功提交时合并暂存集合；抛错直接丢弃暂存集合，使误走 nonTxDb 的删除真实泄漏。
        committedImagesById.clear();
        for (const id of txImages) committedImagesById.add(id);
        return result;
      });
      obTxSpy.mockImplementation(wrappedObTxSpy);
      const job = { data: { teamId, skillId } };
      return {
        queries,
        obTxSpy,
        txLogs,
        imagesById: committedImagesById,
        run: () => agentSkillDeleteProcessor(job)
      };
    };

    for (const avatar of [null, '/api/system/img/avatar/team/my-avatar.png']) {
      const testCase = await runFolderCase(avatar);
      await expect(testCase.run()).resolves.toBeUndefined();
      expect(deleteSandboxesSpy).not.toHaveBeenCalled();
      expect(testCase.obTxSpy).toHaveBeenCalledTimes(1);
      expect(testCase.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
      expect(
        testCase.queries.some((q) => q.sql.includes('delete from `agent_skills_versions`'))
      ).toBe(true);
      expect(
        testCase.queries.some((q) => q.sql.includes('delete from `resource_permissions`'))
      ).toBe(true);
      expect(testCase.queries.some((q) => q.sql.includes('delete from `agent_skills`'))).toBe(true);
      if (avatar !== null) {
        expect(testCase.queries.some((q) => q.sql.includes('`s3_ttls`'))).toBe(true);
      }
    }

    const legacyAvatarId = createEntityId();
    const legacyCase = await runFolderCase(`/api/system/img/${legacyAvatarId}.png`, {
      legacyAvatarId
    });
    await expect(legacyCase.run()).resolves.toBeUndefined();
    expect(deleteSandboxesSpy).not.toHaveBeenCalled();
    expect(legacyCase.obTxSpy).toHaveBeenCalledTimes(1);
    expect(legacyCase.obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    const deleteTxLog = legacyCase.txLogs[0] ?? [];
    expect(deleteTxLog.some((s) => s.includes('delete from `images`'))).toBe(true);
    expect(deleteTxLog.some((s) => s.includes('delete from `agent_skills_versions`'))).toBe(true);
    expect(deleteTxLog.some((s) => s.includes('delete from `resource_permissions`'))).toBe(true);
    expect(deleteTxLog.some((s) => s.includes('delete from `agent_skills`'))).toBe(true);
    expect(legacyCase.imagesById.size).toBe(0);

    // 事务后续删除失败时，同事务内删除的头像记录必须回滚恢复
    const rollbackAvatarId = createEntityId();
    const rollbackCase = await runFolderCase(`/api/system/img/${rollbackAvatarId}.png`, {
      legacyAvatarId: rollbackAvatarId,
      failOnSql: (sqlText) =>
        sqlText.includes('delete from `agent_skills`')
          ? new Error('simulated skill delete failure')
          : undefined
    });
    await expect(rollbackCase.run()).rejects.toThrow('simulated skill delete failure');
    expect(rollbackCase.obTxSpy).toHaveBeenCalledTimes(1);
    expect(rollbackCase.imagesById.has(rollbackAvatarId)).toBe(true);
  });

  it.each([
    { label: 'no avatar, empty chat', avatar: null, populated: false },
    {
      label: 'S3 avatar, empty chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: false
    },
    {
      label: 'legacy avatar, empty chat',
      avatar: `/api/system/img/${createEntityId()}.png`,
      populated: false
    },
    { label: 'no avatar, populated chat', avatar: null, populated: true },
    {
      label: 'S3 avatar, populated chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: true
    }
  ])(
    'fails closed before sandbox, chat child, or OB tx side effects for non-folder skill in hybrid OceanBase mode ($label)',
    async ({ avatar, populated }) => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const skillId = createEntityId();
      const deleteSandboxesSpy = vi
        .spyOn(sandboxSourceCleanup, 'deleteSkillEditSandboxes')
        .mockResolvedValue(undefined);
      const seededChat = populated ? await seedSkillChatInMongo({ teamId, tmbId, skillId }) : null;

      try {
        mockChatTokensMongoOnly();
        const { obTxSpy } = await configureHybridRuntime((q) => {
          if (q.sql.includes('from `agent_skills`')) {
            if (q.sql.includes('where `_id` = ?')) {
              return {
                rows: [
                  {
                    _id: skillId,
                    parent_id: null,
                    type: AgentSkillTypeEnum.skill,
                    avatar
                  }
                ]
              };
            }
            if (q.sql.includes('`delete_time` is not null')) {
              return { rows: [{ _id: skillId }] };
            }
            return { rows: [] };
          }
          return { rows: [], numAffectedRows: 1n };
        });

        const job = { data: { teamId, skillId } };
        await expect(agentSkillDeleteProcessor(job)).rejects.toThrow(
          expect.objectContaining({
            name: DbConfigurationError.name,
            message: expect.stringContaining('Cannot mix oceanbase-capable and mongo-only')
          })
        );
        expect(deleteSandboxesSpy).not.toHaveBeenCalled();
        expect(obTxSpy).not.toHaveBeenCalled();

        if (seededChat) {
          await closeDbRuntime();
          configureDalRuntime({ dialect: 'mongo' });
          expect(
            await readSkillChatCountsInMongo({
              teamId,
              skillId,
              chatId: seededChat.chatId,
              subSessionId: seededChat.subSessionId
            })
          ).toEqual({
            chats: 1,
            chatItems: 1,
            chatItemResponses: 1,
            subagentRuns: 1,
            hasCheckpoint: true
          });
          await cleanupSkillChatInMongo(skillId);
          expect(
            await readSkillChatCountsInMongo({
              teamId,
              skillId,
              chatId: seededChat.chatId,
              subSessionId: seededChat.subSessionId
            })
          ).toEqual({
            chats: 0,
            chatItems: 0,
            chatItemResponses: 0,
            subagentRuns: 0,
            hasCheckpoint: false
          });
        }
      } finally {
        await closeDbRuntime();
        configureDalRuntime({ dialect: 'mongo' });
        if (seededChat) {
          await cleanupSkillChatInMongo(skillId);
        }
      }
    }
  );

  it('fails closed in deleteChatResourcesBySource(skillEdit) under hybrid OceanBase mode before deleting populated chat children', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const skillId = createEntityId();
    const seededChat = await seedSkillChatInMongo({ teamId, tmbId, skillId });

    try {
      mockChatTokensMongoOnly();
      await configureHybridRuntime(() => ({ rows: [], numAffectedRows: 0n }));

      await expect(
        deleteChatResourcesBySource({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId
        })
      ).rejects.toThrow(
        expect.objectContaining({
          name: DbConfigurationError.name,
          message: expect.stringContaining('Cannot mix oceanbase-capable and mongo-only')
        })
      );

      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
      expect(
        await readSkillChatCountsInMongo({
          teamId,
          skillId,
          chatId: seededChat.chatId,
          subSessionId: seededChat.subSessionId
        })
      ).toEqual({
        chats: 1,
        chatItems: 1,
        chatItemResponses: 1,
        subagentRuns: 1,
        hasCheckpoint: true
      });
      await cleanupSkillChatInMongo(skillId);
      expect(
        await readSkillChatCountsInMongo({
          teamId,
          skillId,
          chatId: seededChat.chatId,
          subSessionId: seededChat.subSessionId
        })
      ).toEqual({
        chats: 0,
        chatItems: 0,
        chatItemResponses: 0,
        subagentRuns: 0,
        hasCheckpoint: false
      });
    } finally {
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
      await cleanupSkillChatInMongo(skillId);
    }
  });

  it.each([
    { label: 'no avatar, empty chat', avatar: null, populated: false },
    {
      label: 'S3 avatar, empty chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: false
    },
    { label: 'no avatar, populated chat', avatar: null, populated: true },
    {
      label: 'S3 avatar, populated chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: true
    }
  ])(
    'completes non-folder skill hard delete on OceanBase when all five chat repos support OceanBase ($label)',
    async ({ avatar, populated }) => {
      const teamId = createEntityId();
      const skillId = createEntityId();
      const deleteSandboxesSpy = vi
        .spyOn(sandboxSourceCleanup, 'deleteSkillEditSandboxes')
        .mockResolvedValue(undefined);
      const realAvatarSource = new s3AvatarSource.S3AvatarSource();
      vi.spyOn(s3AvatarSource, 'getS3AvatarSource').mockReturnValue(realAvatarSource);
      const baseChatSource = s3ChatSource.getS3ChatSource();
      vi.spyOn(s3ChatSource, 'getS3ChatSource').mockReturnValue(baseChatSource);
      const scheduleChatFilesDeletionByPrefixSpy = vi
        .spyOn(baseChatSource, 'scheduleChatFilesDeletionByPrefix')
        .mockResolvedValue(undefined);
      vi.spyOn(s3LifecycleDispatcher, 'flushS3TtlRecords').mockResolvedValue(undefined);

      enableOceanBaseChatCapabilityIfMissing();
      const { queries, obTxSpy, insertedS3Ttls, counts, getChatCounts } =
        await configureOceanBaseSkillAndChatRuntime({
          skillId,
          avatar,
          populated
        });

      const job = { data: { teamId, skillId } };
      await expect(agentSkillDeleteProcessor(job)).resolves.toBeUndefined();

      expect(deleteSandboxesSpy).toHaveBeenCalledTimes(1);
      expect(deleteSandboxesSpy).toHaveBeenCalledWith([skillId]);
      expect(obTxSpy).toHaveBeenCalledTimes(2);
      for (const call of obTxSpy.mock.calls) {
        expect(call[0]).not.toHaveProperty('timeoutScope', 'commit');
      }

      for (const spec of CHAT_OCEANBASE_TABLE_SPECS) {
        expect(
          queries.some((q) => new RegExp(`\\bfrom\\s+\`${spec.table}\``, 'i').test(q.sql))
        ).toBe(true);
        if (populated) {
          expect(
            queries.some((q) =>
              new RegExp(`^\\s*delete\\s+from\\s+\`${spec.table}\``, 'i').test(q.sql)
            )
          ).toBe(true);
        }
      }
      expect(getChatCounts()).toEqual({
        chats: 0,
        chatitems: 0,
        chat_item_responses: 0,
        chat_subagent_items: 0,
        chat_checkpoints: 0
      });

      expect(
        queries.some((q) => q.sql.toLowerCase().includes('delete from `agent_skills_versions`'))
      ).toBe(true);
      expect(
        queries.some((q) => q.sql.toLowerCase().includes('delete from `resource_permissions`'))
      ).toBe(true);
      expect(queries.some((q) => q.sql.toLowerCase().includes('delete from `agent_skills`'))).toBe(
        true
      );
      expect(counts).toEqual({
        agentSkills: 0,
        agentSkillsVersions: 0,
        resourcePermissions: 0
      });

      expect(scheduleChatFilesDeletionByPrefixSpy).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        tx: expect.objectContaining({ dialect: 'oceanbase' })
      });
      expect(
        insertedS3Ttls.some((entry) =>
          entry.parameters.includes(
            buildToolOutputSpillPrefix({
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: skillId
            })
          )
        )
      ).toBe(true);
      expect(
        insertedS3Ttls.some((entry) =>
          entry.parameters.includes(getSkillPackagePrefix({ teamId, skillId }))
        )
      ).toBe(true);
      if (avatar !== null) {
        expect(
          insertedS3Ttls.some((entry) => entry.parameters.includes('avatar/team/my-avatar.png'))
        ).toBe(true);
      }
    }
  );

  it('completes deleteChatResourcesBySource(skillEdit) on OceanBase when all five chat repos support OceanBase', async () => {
    const skillId = createEntityId();
    const baseChatSource = s3ChatSource.getS3ChatSource();
    vi.spyOn(s3ChatSource, 'getS3ChatSource').mockReturnValue(baseChatSource);
    const scheduleChatFilesDeletionByPrefixSpy = vi
      .spyOn(baseChatSource, 'scheduleChatFilesDeletionByPrefix')
      .mockResolvedValue(undefined);
    vi.spyOn(s3LifecycleDispatcher, 'flushS3TtlRecords').mockResolvedValue(undefined);

    enableOceanBaseChatCapabilityIfMissing();
    const { queries, obTxSpy, insertedS3Ttls, getChatCounts } =
      await configureOceanBaseSkillAndChatRuntime({
        skillId,
        avatar: null,
        populated: true
      });

    await expect(
      deleteChatResourcesBySource({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId
      })
    ).resolves.toBeUndefined();

    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    for (const spec of CHAT_OCEANBASE_TABLE_SPECS) {
      expect(
        queries.some((q) => new RegExp(`^\\s*delete\\s+from\\s+\`${spec.table}\``, 'i').test(q.sql))
      ).toBe(true);
    }
    expect(getChatCounts()).toEqual({
      chats: 0,
      chatitems: 0,
      chat_item_responses: 0,
      chat_subagent_items: 0,
      chat_checkpoints: 0
    });
    expect(scheduleChatFilesDeletionByPrefixSpy).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      tx: expect.objectContaining({ dialect: 'oceanbase' })
    });
    expect(
      insertedS3Ttls.some((entry) =>
        entry.parameters.includes(
          buildToolOutputSpillPrefix({
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId
          })
        )
      )
    ).toBe(true);
  });

  it.each([
    { label: 'no avatar, empty chat', avatar: undefined, populated: false },
    {
      label: 'S3 avatar, empty chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: false
    },
    { label: 'no avatar, populated chat', avatar: undefined, populated: true },
    {
      label: 'S3 avatar, populated chat',
      avatar: '/api/system/img/avatar/team/my-avatar.png',
      populated: true
    }
  ])(
    'completes end-to-end non-folder skill hard delete in Mongo mode with real chat cleanup and S3 TTL outbox ($label)',
    async ({ avatar, populated }) => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const skillId = createEntityId();
      const deleteSandboxesSpy = vi
        .spyOn(sandboxSourceCleanup, 'deleteSkillEditSandboxes')
        .mockResolvedValue(undefined);
      const realAvatarSource = new s3AvatarSource.S3AvatarSource();
      vi.spyOn(s3AvatarSource, 'getS3AvatarSource').mockReturnValue(realAvatarSource);
      const baseChatSource = s3ChatSource.getS3ChatSource();
      vi.spyOn(s3ChatSource, 'getS3ChatSource').mockReturnValue(baseChatSource);
      const scheduleChatFilesDeletionByPrefixSpy = vi
        .spyOn(baseChatSource, 'scheduleChatFilesDeletionByPrefix')
        .mockResolvedValue(undefined);
      vi.spyOn(s3LifecycleDispatcher, 'flushS3TtlRecords').mockResolvedValue(undefined);

      await insertAgentSkillDoc({
        _id: skillId,
        teamId,
        tmbId,
        name: `Mongo Delete ${skillId.slice(-6)}`,
        type: AgentSkillTypeEnum.skill,
        source: AgentSkillSourceEnum.personal,
        creationStatus: AgentSkillCreationStatusEnum.ready,
        deleteTime: new Date('2026-06-01T00:00:00.000Z'),
        ...(avatar !== undefined ? { avatar } : {})
      });
      await injectRepo(AgentSkillsVersionRepoToken).create({
        data: {
          skillId,
          tmbId,
          versionName: 'v0',
          storageKey: `agent-skills/${teamId}/${skillId}/v0.tar.zst`,
          runtimeSkills: []
        }
      });
      await insertResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceId: skillId,
        tmbId,
        permission: OwnerRoleVal
      });
      const seededChat = populated ? await seedSkillChatInMongo({ teamId, tmbId, skillId }) : null;

      try {
        const job = { data: { teamId, skillId } };
        await expect(agentSkillDeleteProcessor(job)).resolves.toBeUndefined();

        expect(deleteSandboxesSpy).toHaveBeenCalledTimes(1);
        expect(deleteSandboxesSpy).toHaveBeenCalledWith([skillId]);

        if (seededChat) {
          expect(
            await readSkillChatCountsInMongo({
              teamId,
              skillId,
              chatId: seededChat.chatId,
              subSessionId: seededChat.subSessionId
            })
          ).toEqual({
            chats: 0,
            chatItems: 0,
            chatItemResponses: 0,
            subagentRuns: 0,
            hasCheckpoint: false
          });
        }

        expect(await findAgentSkillById(skillId)).toBeNull();
        expect(
          await injectRepo(AgentSkillsVersionRepoToken).findPageBySkillId({ skillId })
        ).toMatchObject({ list: [], total: 0 });
        expect(
          await findResourcePermissionDocs({
            teamId: new Types.ObjectId(teamId),
            resourceType: PerResourceTypeEnum.agentSkill,
            resourceId: new Types.ObjectId(skillId)
          })
        ).toEqual([]);

        // 事务回调可能因 Mongo 瞬态冲突（如首次建索引）被驱动重放，因此断言至少调用一次且入参正确。
        expect(scheduleChatFilesDeletionByPrefixSpy).toHaveBeenCalled();
        expect(scheduleChatFilesDeletionByPrefixSpy).toHaveBeenCalledWith({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId,
          tx: expect.anything()
        });

        const s3TtlDocs = await connectionMongo.connection
          .db!.collection('s3_ttls')
          .find({
            $or: [
              { prefixKey: getSkillPackagePrefix({ teamId, skillId }) },
              {
                prefixKey: buildToolOutputSpillPrefix({
                  sourceType: ChatSourceTypeEnum.skillEdit,
                  sourceId: skillId
                })
              },
              ...(avatar ? [{ minioKey: 'avatar/team/my-avatar.png' }] : [])
            ]
          })
          .toArray();
        expect(
          s3TtlDocs.some((doc) => doc.prefixKey === getSkillPackagePrefix({ teamId, skillId }))
        ).toBe(true);
        expect(
          s3TtlDocs.some(
            (doc) =>
              doc.prefixKey ===
              buildToolOutputSpillPrefix({
                sourceType: ChatSourceTypeEnum.skillEdit,
                sourceId: skillId
              })
          )
        ).toBe(true);
        if (avatar) {
          expect(s3TtlDocs.some((doc) => doc.minioKey === 'avatar/team/my-avatar.png')).toBe(true);
        }
      } finally {
        await Promise.all([
          deleteAgentSkillDocs({ _id: new Types.ObjectId(skillId) }),
          injectRepo(AgentSkillsVersionRepoToken).deleteBySkillIds({ skillIds: [skillId] }),
          deleteResourcePermissionDocs({
            teamId: new Types.ObjectId(teamId),
            resourceType: PerResourceTypeEnum.agentSkill,
            resourceId: new Types.ObjectId(skillId)
          }),
          cleanupSkillChatInMongo(skillId),
          connectionMongo.connection.db!.collection('s3_ttls').deleteMany({
            $or: [
              { prefixKey: getSkillPackagePrefix({ teamId, skillId }) },
              {
                prefixKey: buildToolOutputSpillPrefix({
                  sourceType: ChatSourceTypeEnum.skillEdit,
                  sourceId: skillId
                })
              },
              ...(avatar ? [{ minioKey: 'avatar/team/my-avatar.png' }] : [])
            ]
          })
        ]);
      }
    }
  );
});
