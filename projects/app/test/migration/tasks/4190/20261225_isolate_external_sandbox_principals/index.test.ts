import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import * as dbRuntime from '@fastgpt/dal/db/runtime';
import type {
  SandboxInstanceDTO,
  SandboxResourceRef
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import {
  generateSandboxId,
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum as S
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum as CS, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationProgressInput
} from '@fastgpt/global/migration/schema';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { parseRestorableSandboxArchive } from '@fastgpt/service/core/ai/sandbox/application/archive';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import zhCN from '@fastgpt/web/i18n/zh-CN/system_migration.json';
import zhHant from '@fastgpt/web/i18n/zh-Hant/system_migration.json';
import en from '@fastgpt/web/i18n/en/system_migration.json';
import ar from '@fastgpt/web/i18n/ar/system_migration.json';
import koKR from '@fastgpt/web/i18n/ko-KR/system_migration.json';
import trTR from '@fastgpt/web/i18n/tr-TR/system_migration.json';
import {
  systemMigrations,
  type SystemMigration,
  type SystemMigrationContext
} from '@/migration/registry';
import { createSystemMigrationRunner, SystemMigrationLeaseLostError } from '@/migration/runner';
import {
  getSystemMigrationList,
  retrySystemMigration,
  startManualSystemMigration
} from '@/migration/service';
import {
  EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID,
  migrateExternalSandboxPrincipals
} from '@/migration/tasks/4190/20261225_isolate_external_sandbox_principals';

const mocks = vi.hoisted(() => ({ archive: vi.fn(), del: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/application/archive')
  >()),
  archiveSandboxResource: mocks.archive
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/application/resource')
  >()),
  deleteSandboxResource: mocks.del
}));

class MigrationTestFailError extends Error {
  constructor(readonly input: SystemMigrationFailureInput) {
    super(input.message);
  }
}

const oid = () => new Types.ObjectId().toHexString();
const sandboxCol = () => connectionMongo.connection.collection('agent_sandbox_instances_v3');
const chatCol = () => connectionMongo.connection.collection('chats');
const findSandbox = (id: Types.ObjectId) => sandboxCol().findOne({ _id: id });
const appSandboxId = (sourceId: string, userId: string) =>
  generateSandboxId({ sourceType: ChatSourceTypeEnum.app, sourceId, userId });
const shareUid = (outLinkId: string, outLinkUid: string) =>
  resolveAppSandboxUserId({ type: 'share', outLinkId, outLinkUid });
const makeArchive = (objectKey: string, sizeBytes = 1024) => ({
  archive: { objectKey, generation: 'gen1', format: 'tar.zst', sizeBytes, archivedAt: new Date() }
});
const makeOp = (type: string, previousStatus: string = S.running) => ({
  id: `op-${type}`,
  type,
  phase: 'claimed',
  previousStatus,
  startedAt: new Date(),
  heartbeatAt: new Date()
});

type ContextState = {
  checkpoint?: Record<string, unknown>;
  failedRecords: SystemMigrationFailedRecord[];
};

const createContext = (assertActiveImpl?: () => Promise<void>, sharedState?: ContextState) => {
  const state: ContextState = sharedState ?? { failedRecords: [] };
  const progressEvents: SystemMigrationProgressInput[] = [];
  const failedSnapshots: SystemMigrationFailedRecord[][] = [];
  const failCalls: SystemMigrationFailureInput[] = [];
  const context: SystemMigrationContext = {
    migrationId: EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID,
    runId: 'run-test-1',
    signal: new AbortController().signal,
    getCheckpoint: vi.fn(async (schema) =>
      state.checkpoint === undefined ? undefined : schema.parse(state.checkpoint)
    ),
    getFailedRecords: vi.fn(async () => state.failedRecords),
    reportFailedRecords: vi.fn(async (records) => {
      state.failedRecords = records;
      failedSnapshots.push(records);
    }),
    saveCheckpoint: vi.fn(async (checkpoint, tx) => {
      const commit = () => {
        state.checkpoint = checkpoint;
      };
      if (tx) tx.afterCommit(commit);
      else commit();
    }),
    reportProgress: vi.fn(async (p) => void progressEvents.push(p)),
    assertActive: vi.fn(async () => void (await assertActiveImpl?.())),
    fail: vi.fn(async (error): Promise<never> => {
      if (error.failedRecords !== undefined) state.failedRecords = error.failedRecords;
      failCalls.push(error);
      throw new MigrationTestFailError(error);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };
  return { context, state, progressEvents, failedSnapshots, failCalls };
};

const insertSandbox = async (opts: {
  sourceId: string;
  userId: string;
  sourceType?: ChatSourceTypeEnum;
  status?: string;
  storage?: Record<string, unknown>;
  operation?: Record<string, unknown> | null;
}) => {
  const sourceType = opts.sourceType ?? ChatSourceTypeEnum.app;
  const sandboxId = generateSandboxId({ sourceType, sourceId: opts.sourceId, userId: opts.userId });
  const now = new Date();
  const res = await sandboxCol().insertOne({
    provider: SANDBOX_PROVIDER,
    sandboxId,
    sourceType,
    sourceId: opts.sourceId,
    userId: opts.userId,
    status: opts.status ?? S.archived,
    teamId: oid(),
    lastActiveAt: now,
    createdAt: now,
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
    ...(opts.operation !== undefined ? { operation: opts.operation } : {})
  });
  return { _id: res.insertedId, sandboxId };
};

type ChatSpec = { source?: string; psType?: string; psId?: string };
const chatSpec = (source: CS, psId?: string): ChatSpec => ({ source, psType: source, psId });

const insertChat = async ({
  appId,
  outLinkUid,
  spec
}: {
  appId: string;
  outLinkUid: string;
  spec: ChatSpec;
}) => {
  await chatCol().insertOne({
    chatId: `chat-${oid()}`,
    teamId: new Types.ObjectId(),
    tmbId: new Types.ObjectId(),
    sourceType: ChatSourceTypeEnum.app,
    appId: new Types.ObjectId(appId),
    ...(spec.source ? { source: spec.source } : {}),
    outLinkUid,
    ...(spec.psType || spec.psId
      ? {
          publishSource: {
            ...(spec.psType ? { type: spec.psType } : {}),
            ...(spec.psId ? { id: new Types.ObjectId(spec.psId) } : {})
          }
        }
      : {})
  });
};

const installArchiveAndDeleteMocks = (suffix: string) => {
  mocks.archive.mockImplementation(async (dto: SandboxInstanceDTO) => {
    await sandboxCol().updateOne(
      { _id: new Types.ObjectId(dto._id) },
      { $set: { status: S.archived, storage: makeArchive(`${dto.sandboxId}/${suffix}.tar.zst`) } }
    );
    return { status: 'success', resource: dto };
  });
  mocks.del.mockImplementation(async (ref: SandboxResourceRef) => {
    await sandboxCol().deleteOne({ sandboxId: ref.sandboxId });
  });
};

const zeroStats = {
  scannedCount: 0,
  migratedCount: 0,
  archivedThenMigratedCount: 0,
  replacedConflictCount: 0,
  skippedCount: 0
};
const runMigration = (fn?: () => Promise<void>, sharedState?: ContextState) =>
  migrateExternalSandboxPrincipals(createContext(fn, sharedState).context);

describe('20261225_isolate_external_sandbox_principals', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await Promise.all([
      sandboxCol().deleteMany({}),
      chatCol().deleteMany({}),
      connectionMongo.connection.collection('openapis').deleteMany({}),
      connectionMongo.connection.collection('system_migration_states').deleteMany({}),
      connectionMongo.connection.collection('system_migration_failed_records').deleteMany({})
    ]);
  });

  it('M1: provides 6-locale i18n keys and fails closed when primary dialect is oceanbase', async () => {
    const keys = ['name', 'description', 'migrate', 'validation', 'result'].map(
      (k) => `migrations.${EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID}.${k}`
    );
    const locales: Record<string, string>[] = [zhCN, zhHant, en, ar, koKR, trTR];
    for (const dict of locales) {
      for (const key of keys) expect(dict[key]?.trim().length).toBeGreaterThan(0);
    }

    vi.spyOn(dbRuntime, 'getConfiguredDbRuntime').mockReturnValueOnce(
      Object.assign(Object.create(null), { dialect: 'oceanbase' })
    );
    const obRun = createContext();
    await expect(migrateExternalSandboxPrincipals(obRun.context)).rejects.toBeInstanceOf(
      MigrationTestFailError
    );
    expect(obRun.failCalls[0].message).toContain('OceanBase');
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it('M2: migrates archived share/channel/appApiKey/personalApiKey/32-hex UIDs in place, preserves archive, and is idempotent', async () => {
    const [teamId, tmbId, appId, shareId, feishuId] = [oid(), oid(), oid(), oid(), oid()];
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const appKey = await openApiRepo.create({
      data: { type: ApiKeyTypeEnum.app, teamId, tmbId, appId, apiKey: 'fg-app', name: 'A' }
    });
    const personalKey = await openApiRepo.create({
      data: { type: ApiKeyTypeEnum.personal, teamId, tmbId, apiKey: 'fg-p', name: 'P' }
    });

    const uid32 = '507f1f77bcf86cd799439011deadbeef';
    const cases: Array<[string, CS, string, string, string, null?]> = [
      ['share-1', CS.share, shareId, 'share.tar.zst', shareUid(shareId, 'share-1'), null],
      [uid32, CS.share, shareId, '32hex.tar.zst', shareUid(shareId, uid32)],
      [
        'ou_feishu_1',
        CS.feishu,
        feishuId,
        'feishu.tar.zst',
        resolveAppSandboxUserId({ type: 'channel', outLinkId: feishuId, chatUserId: 'ou_feishu_1' })
      ],
      [
        'cust-app-1',
        CS.api,
        appKey._id,
        'appkey.tar.zst',
        resolveAppSandboxUserId({
          type: 'appApiKey',
          appId,
          apiKeyId: appKey._id,
          customUid: 'cust-app-1'
        })
      ],
      [
        'cust-per-1',
        CS.api,
        personalKey._id,
        'perkey.tar.zst',
        resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId,
          apiKeyId: personalKey._id,
          customUid: 'cust-per-1'
        })
      ]
    ];

    const inserted = [];
    for (const [uid, source, psId, key, expected, operation] of cases) {
      await insertChat({ appId, outLinkUid: uid, spec: chatSpec(source, psId) });
      const doc = await insertSandbox({
        sourceId: appId,
        userId: uid,
        storage: makeArchive(key),
        operation
      });
      inserted.push({ _id: doc._id, key, expected });
    }

    const run1 = createContext();
    await expect(migrateExternalSandboxPrincipals(run1.context)).resolves.toEqual({
      ...zeroStats,
      scannedCount: 5,
      migratedCount: 5
    });
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
    expect(run1.progressEvents.map((e) => `${e.key}:${e.status}`)).toEqual(
      expect.arrayContaining([
        'migrate:running',
        'migrate:succeeded',
        'validation:running',
        'validation:succeeded'
      ])
    );

    for (const item of inserted) {
      const doc = await findSandbox(item._id);
      expect(doc?.userId).toBe(item.expected);
      expect(doc?.sandboxId).toBe(appSandboxId(appId, item.expected));
      expect(parseRestorableSandboxArchive(doc?.storage?.archive)).toMatchObject({
        objectKey: item.key,
        format: 'tar.zst',
        sizeBytes: 1024
      });
    }

    await expect(runMigration()).resolves.toEqual(zeroStats);
  });

  it('M3: interleaves archive-then-migrate, replaces conflicting new sandboxes after old archive, triggers real E11000, and preserves cumulative counts on retry', async () => {
    const [appId, shareId] = [oid(), oid()];
    const setupShare = async (opts: {
      uid: string;
      status: string;
      key?: string;
      op?: string;
      conflictStatus?: string;
      conflictKey?: string;
    }) => {
      await insertChat({ appId, outLinkUid: opts.uid, spec: chatSpec(CS.share, shareId) });
      const legacy = await insertSandbox({
        sourceId: appId,
        userId: opts.uid,
        status: opts.status,
        ...(opts.key ? { storage: makeArchive(opts.key) } : {}),
        ...(opts.op ? { operation: makeOp(opts.op) } : {})
      });
      const targetUserId = shareUid(shareId, opts.uid);
      const conflict = opts.conflictStatus
        ? await insertSandbox({
            sourceId: appId,
            userId: targetUserId,
            status: opts.conflictStatus,
            ...(opts.conflictKey ? { storage: makeArchive(opts.conflictKey) } : {})
          })
        : null;
      return {
        ...legacy,
        targetUserId,
        targetSandboxId: appSandboxId(appId, targetUserId),
        conflict
      };
    };

    const hotA = await setupShare({ uid: 'hot-a', status: S.running });
    const hotB = await setupShare({ uid: 'hot-b', status: S.stopped });
    const hotC = await setupShare({ uid: 'hot-c', status: S.running, conflictStatus: S.running });
    const archG = await setupShare({
      uid: 'arch-g',
      status: S.archived,
      key: 'legacy-g.tar.zst',
      conflictStatus: S.archived,
      conflictKey: 'new-g.tar.zst'
    });
    const failD = await setupShare({ uid: 'fail-d', status: S.running, conflictStatus: S.running });
    const delFailH = await setupShare({
      uid: 'del-fail-h',
      status: S.archived,
      key: 'legacy-h.tar.zst',
      conflictStatus: S.running
    });
    const transE = await setupShare({ uid: 'trans-e', status: S.archiving, op: 'archive' });
    const e11000F = await setupShare({
      uid: 'e11000-f',
      status: S.archived,
      key: 'legacy-f.tar.zst'
    });

    const events: string[] = [];
    let aMigratedBeforeB = false;
    let cArchivedBeforeNewCDeleted = false;

    installArchiveAndDeleteMocks('migrated');
    const baseArchive = mocks.archive.getMockImplementation()!;
    mocks.archive.mockImplementation(async (dto: SandboxInstanceDTO) => {
      events.push(`archive:${dto.sandboxId}`);
      if (dto.sandboxId === hotB.sandboxId) {
        const docA = await findSandbox(hotA._id);
        aMigratedBeforeB =
          docA?.userId === hotA.targetUserId && docA?.sandboxId === hotA.targetSandboxId;
      }
      if (dto.sandboxId === failD.sandboxId) return { status: 'failed', error: 'S3 timeout' };
      return baseArchive(dto);
    });

    const baseDelete = mocks.del.getMockImplementation()!;
    mocks.del.mockImplementation(async (ref: SandboxResourceRef) => {
      events.push(`delete:${ref.sandboxId}`);
      if (ref.sandboxId === hotC.conflict!.sandboxId) {
        const docC = await findSandbox(hotC._id);
        cArchivedBeforeNewCDeleted =
          docC?.status === S.archived &&
          Boolean(parseRestorableSandboxArchive(docC?.storage?.archive));
      }
      if (ref.sandboxId === delFailH.conflict!.sandboxId) throw new Error('Delete timeout');
      return baseDelete(ref);
    });

    // F 初始无冲突：在 CAS 前的 assertActive 并发插入目标文档，真实命中 MongoDB E11000。
    let injectedE11000 = false;
    const sharedState: ContextState = { failedRecords: [] };
    const run1 = createContext(async () => {
      if (
        !injectedE11000 &&
        (await findSandbox(archG._id))?.userId === archG.targetUserId &&
        mocks.del.mock.calls.some((args) => args[0]?.sandboxId === delFailH.conflict!.sandboxId)
      ) {
        injectedE11000 = true;
        await insertSandbox({ sourceId: appId, userId: e11000F.targetUserId, status: S.running });
      }
    }, sharedState);

    await expect(migrateExternalSandboxPrincipals(run1.context)).rejects.toBeInstanceOf(
      MigrationTestFailError
    );
    expect(aMigratedBeforeB).toBe(true);
    expect(cArchivedBeforeNewCDeleted).toBe(true);
    expect(events.indexOf(`archive:${hotC.sandboxId}`)).toBeLessThan(
      events.indexOf(`delete:${hotC.conflict!.sandboxId}`)
    );
    expect(await findSandbox(failD.conflict!._id)).not.toBeNull();
    expect(await findSandbox(hotC.conflict!._id)).toBeNull();
    expect(await findSandbox(archG.conflict!._id)).toBeNull();
    expect((await findSandbox(archG._id))?.storage?.archive?.objectKey).toBe('legacy-g.tar.zst');
    expect((await findSandbox(delFailH._id))?.userId).toBe('del-fail-h');

    const failRecords = run1.failCalls[0].failedRecords ?? [];
    expect(failRecords.map((r) => r.data.id)).toEqual([
      String(failD._id),
      String(delFailH._id),
      String(transE._id),
      String(e11000F._id)
    ]);
    expect(failRecords.at(-1)?.reason.message).toContain('recreated concurrently');
    expect(run1.failedSnapshots.at(-1)).toEqual(failRecords);

    await sandboxCol().updateOne(
      { _id: transE._id },
      { $set: { status: S.stopped }, $unset: { operation: '' } }
    );
    mocks.archive.mockReset();
    mocks.del.mockReset();
    installArchiveAndDeleteMocks('retry');

    // 同一任务带断点重试：保留首轮已提交计数，返回全量累计统计（8 条全部迁完、5 次冲突替换）。
    await expect(runMigration(undefined, sharedState)).resolves.toEqual({
      scannedCount: 8,
      migratedCount: 3,
      archivedThenMigratedCount: 5,
      replacedConflictCount: 5,
      skippedCount: 0
    });

    mocks.archive.mockClear();
    mocks.del.mockClear();
    await expect(runMigration()).resolves.toEqual(zeroStats);
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
  });

  it('M4: protects 24-hex/prefixed/skillEdit sandboxes, skips mixed missing channel IDs and ambiguous/deleting cases, and aborts on lease loss', async () => {
    const [tmbId, appId, linkA, linkB, deletedKeyId] = [oid(), oid(), oid(), oid(), oid()];
    const untouchedMember = await insertSandbox({
      sourceId: appId,
      userId: tmbId,
      status: S.running
    });
    const untouchedPrefixed = await insertSandbox({
      sourceId: appId,
      userId: shareUid(linkA, 'done'),
      storage: makeArchive('done.tar.zst')
    });
    const untouchedSkill = await insertSandbox({
      sourceId: oid(),
      userId: ChatSourceTypeEnum.skillEdit,
      sourceType: ChatSourceTypeEnum.skillEdit,
      status: S.running
    });

    const share = chatSpec(CS.share, linkA);
    const skipCases: Array<
      [
        string,
        ChatSpec[],
        { status?: string; storage?: Record<string, unknown>; operation?: Record<string, unknown> }?
      ]
    > = [
      ['skip-no-chat', []],
      ['skip-no-ps-id', [chatSpec(CS.share)]],
      ['skip-mixed-missing-ps-id', [share, chatSpec(CS.share)]],
      ['skip-multi-share', [share, chatSpec(CS.share, linkB)]],
      ['skip-ps-type-ambiguity', [share, { psType: CS.api }]],
      ['skip-deleted-key', [chatSpec(CS.api, deletedKeyId)]],
      ['skip-mcp-publish', [chatSpec(CS.mcpPublish, linkA)]],
      [
        'skip-bad-archive',
        [share],
        { storage: { archive: { objectKey: 'bad.zip', format: 'zip', sizeBytes: 100 } } }
      ],
      ['skip-deleting-op', [share], { status: S.deleting, operation: makeOp('delete', S.stopped) }]
    ];

    for (const [uid, chats, opts] of skipCases) {
      for (const spec of chats) await insertChat({ appId, outLinkUid: uid, spec });
      await insertSandbox({
        sourceId: appId,
        userId: uid,
        ...(opts ?? { storage: makeArchive(`${uid}.tar.zst`) })
      });
    }

    const skipRun = createContext();
    await expect(migrateExternalSandboxPrincipals(skipRun.context)).resolves.toEqual({
      ...zeroStats,
      scannedCount: skipCases.length,
      skippedCount: skipCases.length
    });
    expect(skipRun.failCalls).toHaveLength(0);
    expect(skipRun.failedSnapshots).toHaveLength(0);
    expect(mocks.archive).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
    expect((await findSandbox(untouchedMember._id))?.userId).toBe(tmbId);
    expect((await findSandbox(untouchedPrefixed._id))?.sandboxId).toBe(untouchedPrefixed.sandboxId);
    expect((await findSandbox(untouchedSkill._id))?.userId).toBe(ChatSourceTypeEnum.skillEdit);

    await insertChat({ appId, outLinkUid: 'lease-abort', spec: share });
    const leaseTarget = await insertSandbox({
      sourceId: appId,
      userId: 'lease-abort',
      status: S.running
    });
    let activeCalls = 0;
    await expect(
      runMigration(async () => {
        if (++activeCalls >= 2) throw new SystemMigrationLeaseLostError();
      })
    ).rejects.toBeInstanceOf(SystemMigrationLeaseLostError);
    expect(mocks.archive).not.toHaveBeenCalled();
    expect((await findSandbox(leaseTarget._id))?.userId).toBe('lease-abort');
  });

  it('M5: resumes across batches via checkpoint, validates all persisted isolated records, and returns cumulative counts after repair', async () => {
    const [appId, shareId] = [oid(), oid()];
    const total = 101;
    const now = new Date();
    const chatDocs = [];
    const sandboxDocs = [];
    for (let i = 0; i < total; i += 1) {
      const uid = `batch-user-${i}`;
      chatDocs.push({
        chatId: `chat-${i}-${oid()}`,
        teamId: new Types.ObjectId(),
        tmbId: new Types.ObjectId(),
        sourceType: ChatSourceTypeEnum.app,
        appId: new Types.ObjectId(appId),
        source: CS.share,
        outLinkUid: uid,
        publishSource: { type: CS.share, id: new Types.ObjectId(shareId) }
      });
      sandboxDocs.push({
        provider: SANDBOX_PROVIDER,
        sandboxId: appSandboxId(appId, uid),
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        userId: uid,
        status: S.archived,
        teamId: oid(),
        lastActiveAt: now,
        createdAt: now,
        storage: makeArchive(`batch-${i}.tar.zst`)
      });
    }
    await chatCol().insertMany(chatDocs);
    const inserted = await sandboxCol().insertMany(sandboxDocs);
    const firstId = inserted.insertedIds[0];

    // 首轮迁完第 1 批（100 条）后在进入第 2 批前中断，模拟跨批中断。
    const sharedState: ContextState = { failedRecords: [] };
    let batchAssertCount = 0;
    const run1 = createContext(async () => {
      if (batchAssertCount === 102) throw new Error('Simulated batch boundary interruption');
      batchAssertCount += 1;
    }, sharedState);
    await expect(migrateExternalSandboxPrincipals(run1.context)).rejects.toThrow(
      'Simulated batch boundary interruption'
    );

    // 人为篡改第 1 批已改名记录的 sandboxId：带断点重跑迁完剩余 1 条后，validation 必须全量检出。
    const firstMigrated = await findSandbox(firstId);
    const validSandboxId = firstMigrated?.sandboxId;
    expect(firstMigrated?.userId).toBe(shareUid(shareId, 'batch-user-0'));
    await sandboxCol().updateOne({ _id: firstId }, { $set: { sandboxId: 'corrupted-sandbox-id' } });

    const run2 = createContext(undefined, sharedState);
    await expect(migrateExternalSandboxPrincipals(run2.context)).rejects.toBeInstanceOf(
      MigrationTestFailError
    );
    expect(run2.failCalls[0].failedRecords).toEqual([
      expect.objectContaining({
        stageKey: 'validation',
        data: { id: String(firstId), sandboxId: 'corrupted-sandbox-id' }
      })
    ]);

    // 修复被篡改的记录后带断点重跑，全量校验 101 条通过并返回同一任务累计计数 101。
    await sandboxCol().updateOne({ _id: firstId }, { $set: { sandboxId: validSandboxId } });
    const run3 = createContext(undefined, sharedState);
    await expect(migrateExternalSandboxPrincipals(run3.context)).resolves.toEqual({
      ...zeroStats,
      scannedCount: total,
      migratedCount: total
    });
    expect(run3.progressEvents).toContainEqual(
      expect.objectContaining({
        key: 'validation',
        status: 'succeeded',
        current: total,
        total
      })
    );
  });

  it('M6: preserves cumulative migration/conflict/skip counts across real runner manual retry and never skips failed records before later succeeded records', async () => {
    const [appId, shareId] = [oid(), oid()];
    const share = chatSpec(CS.share, shareId);
    const task: SystemMigration = systemMigrations.find(
      ({ id }) => id === EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID
    )!;

    // 按 _id 顺序构造：S1(skip) -> A(迁入+替换1个冲突) -> B(首轮归档中失败) -> C(B之后首轮已成功)
    await insertSandbox({ sourceId: appId, userId: 'r-s1', storage: makeArchive('s1.tar.zst') });
    await insertChat({ appId, outLinkUid: 'r-a', spec: share });
    const docA = await insertSandbox({
      sourceId: appId,
      userId: 'r-a',
      storage: makeArchive('a.tar.zst')
    });
    const newA = await insertSandbox({
      sourceId: appId,
      userId: shareUid(shareId, 'r-a'),
      status: S.running
    });
    await insertChat({ appId, outLinkUid: 'r-b', spec: share });
    const docB = await insertSandbox({
      sourceId: appId,
      userId: 'r-b',
      status: S.archiving,
      operation: makeOp('archive')
    });
    await insertChat({ appId, outLinkUid: 'r-c', spec: share });
    const docC = await insertSandbox({
      sourceId: appId,
      userId: 'r-c',
      storage: makeArchive('c.tar.zst')
    });

    installArchiveAndDeleteMocks('runner');
    const runner = createSystemMigrationRunner({
      migrations: [task],
      timing: { scanIntervalMs: 50, heartbeatIntervalMs: 50, leaseDurationMs: 5_000 }
    });

    try {
      await runner.start();
      await startManualSystemMigration(EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID, [task]);
      await runner.wake();

      expect((await getSystemMigrationList([task])).migrations[0]).toMatchObject({
        status: SystemMigrationStatusEnum.failed,
        failedRecordCount: 1
      });
      expect(await findSandbox(newA._id)).toBeNull();
      expect((await findSandbox(docA._id))?.userId).toBe(shareUid(shareId, 'r-a'));
      expect((await findSandbox(docC._id))?.userId).toBe(shareUid(shareId, 'r-c'));
      expect((await findSandbox(docB._id))?.userId).toBe('r-b');
      expect(mocks.del).toHaveBeenCalledTimes(1);

      // B 归档完成后经管理员入口重试：优先处理 B，不漏 B，不重复计 S1，累计结果精确落盘。
      await sandboxCol().updateOne(
        { _id: docB._id },
        {
          $set: { status: S.archived, storage: makeArchive('b.tar.zst') },
          $unset: { operation: '' }
        }
      );
      await retrySystemMigration(EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID, [task]);
      await runner.wake();

      const expectedParams = {
        scannedCount: 4,
        migratedCount: 3,
        archivedThenMigratedCount: 0,
        replacedConflictCount: 1,
        skippedCount: 1
      };
      const succeeded = (await getSystemMigrationList([task])).migrations[0];
      expect(succeeded).toMatchObject({
        status: SystemMigrationStatusEnum.succeeded,
        failedRecordCount: 0,
        result: { key: task.resultKey, params: expectedParams }
      });
      expect(succeeded.progress).toContainEqual(
        expect.objectContaining({
          key: 'validation',
          status: SystemMigrationStatusEnum.succeeded,
          current: 3,
          total: 3
        })
      );
      const stateDoc = await connectionMongo.connection
        .collection<{ _id: string; result?: Record<string, unknown> }>('system_migration_states')
        .findOne({ _id: EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID });
      expect(stateDoc?.result).toEqual(expectedParams);
      expect(mocks.del).toHaveBeenCalledTimes(1);
      const verifiedKeys: Array<[{ _id: Types.ObjectId }, string]> = [
        [docA, 'a.tar.zst'],
        [docB, 'b.tar.zst'],
        [docC, 'c.tar.zst']
      ];
      for (const [doc, key] of verifiedKeys) {
        expect((await findSandbox(doc._id))?.storage?.archive?.objectKey).toBe(key);
      }
    } finally {
      runner.stop();
    }
  });
});
