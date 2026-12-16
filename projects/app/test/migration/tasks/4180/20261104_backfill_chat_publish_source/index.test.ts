import { afterEach, describe, expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoAppChatLog } from '@fastgpt/service/core/app/logs/chatLogsSchema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { backfillChatPublishSource } from '@/migration/tasks/4180/20261104_backfill_chat_publish_source';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  SystemMigrationProgressInputSchema,
  type SystemMigrationFailedRecord,
  type SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const runSmallBatch = (context: SystemMigrationContext) =>
  backfillChatPublishSource(context, {
    backfillBatchSize: 2,
    validationBatchSize: 2,
    progressReportIntervalMs: 0,
    prefetch: false
  });

const oid = () => new Types.ObjectId();
/** 仅模拟升级框架的持久恢复状态；业务记录读写使用真实隔离 Mongo。 */
const createContext = (
  initialCheckpoint?: Record<string, unknown>,
  initialFailures: SystemMigrationFailedRecord[] = []
) => {
  let checkpoint = initialCheckpoint;
  let failures = structuredClone(initialFailures);
  const context = {
    migrationId: '20261104_backfill_chat_publish_source',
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

const seed = async (overrides: Record<string, unknown> = {}) => {
  const record = {
    _id: oid(),
    teamId: oid(),
    appId: oid(),
    source: 'api',
    sourceName: '历史入口',
    ...overrides
  };
  await MongoChat.collection.insertOne(record as any);
  return record;
};

afterEach(() => vi.restoreAllMocks());

describe('backfillChatPublishSource', () => {
  it('从两库已扫描断点重试来源枚举错误，未知来源通过完成校验且不计为渠道 ID 缺失', async () => {
    const chat = await seed({ source: '1111', shareId: 'legacy-share' });
    const log = { _id: oid(), teamId: oid(), appId: oid(), source: '网页读取', totalPoints: 4 };
    await MongoAppChatLog.collection.insertOne(log as any);
    const cursors = {
      chats: { endId: String(chat._id), lastId: String(chat._id), scanned: 1, total: 1 },
      chatLogs: { endId: String(log._id), lastId: String(log._id), scanned: 1 }
    };
    const { context, failures, checkpoint } = createContext(cursors, [
      { stageKey: 'chats', data: { id: String(chat._id) }, reason: { message: 'Invalid source' } },
      { stageKey: 'chatLogs', data: { id: String(log._id) }, reason: { message: 'Invalid source' } }
    ]);

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runSmallBatch(context)).toEqual({
        chats: 1,
        chatLogs: 1,
        missingChannelIds: 0
      });
      expect(failures()).toEqual([]);
      expect(checkpoint()).toMatchObject(cursors);
      expect(await MongoChat.collection.findOne({ _id: chat._id })).toEqual({
        ...chat,
        publishSource: { type: 'unknown' }
      });
      expect(await MongoAppChatLog.collection.findOne({ _id: log._id })).toEqual({
        ...log,
        publishSource: { type: 'unknown' }
      });
    }
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'validation',
      status: 'succeeded',
      current: 2
    });
  });

  it('从已扫描断点重试旧资源类型错误，无需修改旧数据或重置进度', async () => {
    const records = [];
    for (const sourceType of [null, '', 'legacy-resource']) {
      records.push(await seed({ sourceType }));
    }
    const endId = String(records.at(-1)!._id);
    const { context, failures } = createContext(
      {
        chats: { endId, lastId: endId, scanned: 3, total: 3 },
        chatLogs: { endId: null, lastId: null, scanned: 0 }
      },
      records.map((record) => ({
        stageKey: 'chats',
        data: { id: String(record._id) },
        reason: { message: 'Invalid legacy sourceType' }
      }))
    );

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runSmallBatch(context)).toEqual({
        chats: 3,
        chatLogs: 0,
        missingChannelIds: 3
      });
      expect(failures()).toEqual([]);
      for (const record of records) {
        expect(await MongoChat.collection.findOne({ _id: record._id })).toEqual({
          ...record,
          publishSource: { type: 'api' }
        });
      }
    }
  });

  it('回填可靠外链引用，API/MCP 仅保留分类，统计桶使用自身来源且数值不变', async () => {
    const teamId = oid(),
      appId = oid();
    const channel = await MongoOutLink.create({
      teamId,
      appId,
      tmbId: oid(),
      type: 'share',
      shareId: 'public',
      name: '官网'
    });
    const shared = await seed({ teamId, appId, source: 'share', shareId: 'public' });
    const api = await seed();
    const mcp = await seed({ source: 'mcp' });
    const online = await seed({ source: 'online', shareId: 'public' });
    const deleted = await seed({ source: 'share', shareId: 'deleted' });
    const existing = await seed({ publishSource: { type: 'api' }, shareId: 'stale' });
    const logId = oid();
    await MongoAppChatLog.collection.insertOne({
      _id: logId,
      teamId,
      appId,
      source: 'share',
      sourceName: '历史桶',
      chatId: 'history-bucket',
      userId: 'customer',
      chatItemCount: 3,
      totalPoints: 4
    } as any);
    const beforeChats = await MongoChat.collection.find({}).toArray();
    const { context } = createContext();
    const chatWrites = vi.spyOn(MongoChat.collection, 'bulkWrite');
    const logWrites = vi.spyOn(MongoAppChatLog.collection, 'bulkWrite');
    expect(await runSmallBatch(context)).toEqual({
      chats: 6,
      chatLogs: 1,
      missingChannelIds: 5
    });
    expect(chatWrites).toHaveBeenCalledTimes(3);
    expect(logWrites).toHaveBeenCalledTimes(1);
    chatWrites.mockRestore();
    logWrites.mockRestore();
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'chats',
      status: 'running',
      current: 0,
      total: 6
    });
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'chats',
      status: 'succeeded',
      current: 6,
      total: 6
    });
    for (const [progress] of context.reportProgress.mock.calls) {
      if (progress.key === 'chatLogs') expect(progress).not.toHaveProperty('total');
    }
    const read = (id: Types.ObjectId) => MongoChat.collection.findOne({ _id: id });
    expect(String((await read(shared._id))?.publishSource.id)).toBe(String(channel._id));
    expect((await read(api._id))?.publishSource).toEqual({ type: 'api' });
    expect((await read(mcp._id))?.publishSource).toEqual({ type: 'mcp' });
    expect((await read(online._id))?.publishSource).toEqual({ type: 'online' });
    expect((await read(deleted._id))?.publishSource).toEqual({ type: 'share' });
    expect((await read(existing._id))?.publishSource).toEqual({ type: 'api' });
    expect((await read(shared._id))?.sourceName).toBe('历史入口');
    for (const before of beforeChats) {
      const after = await read(before._id);
      expect({ ...after, publishSource: undefined }).toEqual({
        ...before,
        publishSource: undefined
      });
    }
    expect((await MongoOutLink.findById(channel._id).lean())?.shareId).toBe('public');
    expect(await MongoAppChatLog.collection.findOne({ _id: logId })).toMatchObject({
      publishSource: { type: 'share' },
      sourceName: '历史桶',
      chatItemCount: 3,
      totalPoints: 4
    });
    expect(await runSmallBatch(context)).toEqual({
      chats: 6,
      chatLogs: 1,
      missingChannelIds: 5
    });
  });

  it('补算旧断点时保留已处理数量，按原上界统计剩余对话，续跑不重复计数', async () => {
    const id = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));
    await seed({ _id: id(1), publishSource: { type: 'api' } });
    await seed({ _id: id(3) });
    await seed({ _id: id(4) });
    await seed({ _id: id(5) });
    const count = vi.spyOn(MongoChat.collection, 'countDocuments');
    const { context, checkpoint } = createContext({
      chats: { endId: String(id(4)), lastId: String(id(2)), scanned: 2 },
      chatLogs: { endId: null, lastId: null, scanned: 0 }
    });

    expect(await runSmallBatch(context)).toMatchObject({ chats: 4, chatLogs: 0 });
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'chats',
      status: 'running',
      current: 2,
      total: 4
    });
    expect(checkpoint()).toMatchObject({ chats: { total: 4, lastId: String(id(4)) } });
    expect((await MongoChat.collection.findOne({ _id: id(5) }))?.publishSource).toBeUndefined();

    await runSmallBatch(context);
    // 完成校验不再发起全范围计数，唯一一次 count 仅用于补算旧回填进度。
    expect(count).toHaveBeenCalledTimes(1);
  });

  it.each(['delete', 'insert'] as const)(
    '扫描期间%s对话时保持进度范围合法，并在耗尽游标后校准总量',
    async (change) => {
      const id = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));
      for (const n of [1, 2, 4, 5]) await seed({ _id: id(n) });
      const { context, checkpoint } = createContext();
      context.reportProgress.mockImplementation(async (progress) => {
        SystemMigrationProgressInputSchema.parse(progress);
        if (progress.key === 'chats' && progress.status === 'running' && progress.current === 2) {
          if (change === 'delete') {
            await MongoChat.collection.deleteOne({ _id: id(4) });
          } else {
            await seed({ _id: id(3) });
          }
        }
      });

      const total = change === 'insert' ? 5 : 3;
      expect(await runSmallBatch(context)).toMatchObject({ chats: total, chatLogs: 0 });
      expect(context.reportProgress).toHaveBeenCalledWith({
        key: 'chats',
        status: 'running',
        current: 0,
        total: 4
      });
      expect(context.reportProgress).toHaveBeenCalledWith({
        key: 'chats',
        status: 'succeeded',
        current: total,
        total
      });
      expect(checkpoint()).toMatchObject({ chats: { total } });
    }
  );

  it('空对话集合上报 0/0，统计桶不补充 total', async () => {
    const { context, checkpoint } = createContext();
    expect(await runSmallBatch(context)).toEqual({
      chats: 0,
      chatLogs: 0,
      missingChannelIds: 0
    });
    expect(context.reportProgress).toHaveBeenCalledWith({
      key: 'chats',
      status: 'succeeded',
      current: 0,
      total: 0
    });
    expect(checkpoint()).toMatchObject({ chats: { total: 0 } });
    expect(checkpoint()?.chatLogs).not.toHaveProperty('total');
  });

  it('提交后、checkpoint 前中断可重放，扫描和计数不重复', async () => {
    await seed({ shareId: 'stale' });
    await seed({ shareId: 'stale' });
    await seed({ shareId: 'stale' });
    const { context } = createContext();
    const save = context.saveCheckpoint.getMockImplementation()!;
    context.saveCheckpoint.mockImplementationOnce(save).mockRejectedValueOnce(new Error('crash'));
    await expect(runSmallBatch(context)).rejects.toThrow('crash');
    expect(await MongoChat.countDocuments({ 'publishSource.type': 'api' })).toBe(2);
    context.saveCheckpoint.mockImplementation(save);
    const result = await runSmallBatch(context);
    expect(result).toEqual({ chats: 3, chatLogs: 0, missingChannelIds: 3 });
    expect(await MongoChat.countDocuments({})).toBe(3);
    expect(await MongoChat.collection.countDocuments({ shareId: 'stale' })).toBe(3);
  });

  it('错误快照在断点前保存，重试优先修复已跳过记录', async () => {
    const bad = await seed({ teamId: null, shareId: 'keep-until-repaired' });
    await seed();
    const state = createContext();
    await expect(runSmallBatch(state.context)).rejects.toThrow('require repair');
    expect((await MongoChat.collection.findOne({ _id: bad._id }))?.shareId).toBe(
      'keep-until-repaired'
    );
    expect(state.failures()).toEqual([
      expect.objectContaining({ stageKey: 'chats', data: { id: String(bad._id) } })
    ]);
    const checkpointOrder = state.context.saveCheckpoint.mock.invocationCallOrder.at(-1)!;
    expect(
      state.context.reportFailedRecords.mock.invocationCallOrder.some((n) => n < checkpointOrder)
    ).toBe(true);
    await MongoChat.collection.updateOne({ _id: bad._id }, { $set: { teamId: oid() } });
    expect(await runSmallBatch(state.context)).toEqual({
      chats: 2,
      chatLogs: 0,
      missingChannelIds: 2
    });
    expect(state.failures()).toEqual([]);
    expect((await MongoChat.collection.findOne({ _id: bad._id }))?.shareId).toBe(
      'keep-until-repaired'
    );
  });

  it('失去执行权时不写业务数据，也不标记成功', async () => {
    await seed();
    const { context } = createContext();
    context.assertActive.mockRejectedValueOnce(new Error('lease lost'));
    await expect(runSmallBatch(context)).rejects.toThrow('lease lost');
    expect(await MongoChat.countDocuments({ publishSource: { $exists: true } })).toBe(0);
    expect(context.reportProgress.mock.calls).not.toContainEqual([
      { key: 'validation', status: 'succeeded' }
    ]);
  });

  it('批量写入部分成功后异常，不推进该批断点，恢复时安全重放', async () => {
    for (let i = 0; i < 4; i++) await seed();
    const { context, failures } = createContext();
    const original = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    const write = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementationOnce((...args) => original(...args))
      .mockImplementationOnce(async (operations, options) => {
        await original(operations.slice(0, 1), options);
        throw new Error('write interrupted');
      });
    try {
      await expect(runSmallBatch(context)).rejects.toThrow('write interrupted');
    } finally {
      write.mockRestore();
    }
    expect(context.saveCheckpoint.mock.calls.at(-1)?.[0]).toMatchObject({ chats: { scanned: 2 } });
    expect(failures()).toEqual([]);
    expect(await MongoChat.countDocuments({ 'publishSource.type': 'api' })).toBe(3);
    expect(await runSmallBatch(context)).toEqual({
      chats: 4,
      chatLogs: 0,
      missingChannelIds: 4
    });
    expect(await MongoChat.countDocuments({ 'publishSource.type': 'api' })).toBe(4);
  });

  it('历史错误也按批重试，不逐条提交写入', async () => {
    for (let i = 0; i < 3; i++) await seed({ teamId: null });
    const { context, failures } = createContext();
    await expect(runSmallBatch(context)).rejects.toThrow('require repair');
    expect(failures()).toHaveLength(3);
    await MongoChat.collection.updateMany({}, { $set: { teamId: oid() } });
    const write = vi.spyOn(MongoChat.collection, 'bulkWrite');
    try {
      expect(await runSmallBatch(context)).toEqual({
        chats: 3,
        chatLogs: 0,
        missingChannelIds: 3
      });
      expect(write.mock.calls.map(([operations]) => operations.length)).toEqual([2, 1]);
    } finally {
      write.mockRestore();
    }
    expect(failures()).toEqual([]);
  });

  it.each(['checkpoint', 'chats', 'chatLogs'] as const)(
    '校验在%s处中断后从已提交批次恢复，累计数量不重不漏且不重新回填',
    async (interruption) => {
      const chats = [];
      for (let i = 0; i < 3; i++) {
        chats.push(await seed({ publishSource: { type: 'api' } }));
      }
      const logs = [];
      for (let i = 0; i < 3; i++) {
        const log = {
          _id: oid(),
          teamId: oid(),
          appId: oid(),
          publishSource: { type: 'share' }
        };
        await MongoAppChatLog.collection.insertOne(log as any);
        logs.push(log);
      }
      // 上界之后的数据不属于本次迁移，不能被校验或计入结果。
      await seed({ publishSource: { type: 'invalid' } });
      const state = createContext({
        chats: {
          endId: String(chats[2]._id),
          lastId: String(chats[2]._id),
          scanned: 3,
          total: 3
        },
        chatLogs: { endId: String(logs[2]._id), lastId: String(logs[2]._id), scanned: 3 }
      });
      const save = state.context.saveCheckpoint.getMockImplementation()!;
      state.context.saveCheckpoint.mockImplementation(async (value) => {
        if (interruption === 'checkpoint') throw new Error('connection timed out');
        await save(value);
      });
      const interruptedCollection =
        interruption === 'chats' ? MongoChat.collection : MongoAppChatLog.collection;
      const originalFind = interruptedCollection.find.bind(interruptedCollection);
      const interruptedRead = vi
        .spyOn(interruptedCollection, 'find')
        .mockImplementation((...args) => {
          if (Object.hasOwn(args[1]?.projection ?? {}, 'publishSource.type') && args[0]?._id?.$gt) {
            throw new Error('connection timed out');
          }
          return originalFind(...args);
        });
      const chatWrites = vi.spyOn(MongoChat.collection, 'bulkWrite');
      const logWrites = vi.spyOn(MongoAppChatLog.collection, 'bulkWrite');
      const chatCount = vi.spyOn(MongoChat.collection, 'countDocuments');
      const logCount = vi.spyOn(MongoAppChatLog.collection, 'countDocuments');
      await expect(runSmallBatch(state.context)).rejects.toThrow('connection timed out');
      const savedValidation = state.checkpoint()?.validation;
      if (interruption === 'checkpoint') {
        expect(savedValidation).toBeUndefined();
      } else {
        expect(savedValidation).toMatchObject({
          chats: { scanned: interruption === 'chats' ? 2 : 3 },
          chatLogs: { scanned: interruption === 'chatLogs' ? 2 : 0 }
        });
      }

      interruptedRead.mockRestore();
      state.context.saveCheckpoint.mockImplementation(save);
      state.context.reportProgress.mockImplementation(async (progress) => {
        SystemMigrationProgressInputSchema.parse(progress);
      });
      const chatReads = vi.spyOn(MongoChat.collection, 'find');
      const logReads = vi.spyOn(MongoAppChatLog.collection, 'find');
      expect(await runSmallBatch(state.context)).toEqual({
        chats: 3,
        chatLogs: 3,
        missingChannelIds: 6
      });
      for (const [stage, reads] of [
        ['chats', chatReads],
        ['chatLogs', logReads]
      ] as const) {
        const validationReads = reads.mock.calls.filter(([, options]) =>
          Object.hasOwn(options?.projection ?? {}, 'publishSource.type')
        );
        const cursor = (() => {
          if (interruption === 'checkpoint') return;
          if (stage === 'chats') {
            return String(chats[interruption === 'chats' ? 1 : 2]._id);
          }
          if (interruption === 'chatLogs') return String(logs[1]._id);
        })();
        if (interruption === 'chatLogs' && stage === 'chats') {
          expect(validationReads).toHaveLength(0);
          continue;
        }
        expect(validationReads[0][0]).toMatchObject({
          _id: {
            $lte: stage === 'chats' ? chats[2]._id : logs[2]._id,
            ...(cursor ? { $gt: new Types.ObjectId(cursor) } : {})
          }
        });
      }
      expect(chatWrites).not.toHaveBeenCalled();
      expect(logWrites).not.toHaveBeenCalled();
      expect(chatCount).not.toHaveBeenCalled();
      expect(logCount).not.toHaveBeenCalled();
      expect(state.checkpoint()).toMatchObject({
        validation: {
          chats: { scanned: 3, missingChannelIds: 3 },
          chatLogs: { scanned: 3, missingChannelIds: 3 }
        }
      });
      expect(state.context.reportProgress).toHaveBeenLastCalledWith({
        key: 'validation',
        status: 'succeeded',
        current: 6
      });
    }
  );

  it('校验异常按集合和 ID 定位，失败批次不保存计数，修复后重读且保留已有来源', async () => {
    const records = [];
    for (const publishSource of [
      { type: 'api', id: null },
      { type: 'share', id: oid() },
      { type: 'invalid' },
      { type: 'mcp' }
    ]) {
      records.push(await seed({ publishSource }));
    }
    const endId = String(records[3]._id);
    const state = createContext({
      chats: { endId, lastId: endId, scanned: 4, total: 4 },
      chatLogs: { endId: null, lastId: null, scanned: 0 }
    });
    await expect(runSmallBatch(state.context)).rejects.toThrow('valid publish source');
    expect(state.failures()).toEqual([
      expect.objectContaining({
        stageKey: 'validation',
        data: { collection: 'chats', id: String(records[2]._id) }
      })
    ]);
    expect(state.checkpoint()).toMatchObject({
      validation: {
        chats: { lastId: String(records[1]._id), scanned: 2, missingChannelIds: 1 }
      }
    });
    const previousFailures = state.failures();
    const find = MongoChat.collection.find.bind(MongoChat.collection);
    const unavailable = vi.spyOn(MongoChat.collection, 'find').mockImplementation((...args) => {
      if (Object.hasOwn(args[1]?.projection ?? {}, 'publishSource.type')) {
        throw new Error('connection timed out');
      }
      return find(...args);
    });
    await expect(runSmallBatch(state.context)).rejects.toThrow('connection timed out');
    expect(state.failures()).toEqual(previousFailures);
    unavailable.mockRestore();

    await MongoChat.collection.updateOne(
      { _id: records[2]._id },
      { $set: { publishSource: { type: 'unknown' } } }
    );
    expect(await runSmallBatch(state.context)).toEqual({
      chats: 4,
      chatLogs: 0,
      missingChannelIds: 2
    });
    expect(state.failures()).toEqual([]);
    expect((await MongoChat.collection.findOne({ _id: records[0]._id }))?.publishSource).toEqual({
      type: 'api',
      id: null
    });
  });

  it.each(['lease', 'abort'] as const)('校验期间%s失效后不开始下一批或标记成功', async (mode) => {
    const records = [];
    for (let i = 0; i < 3; i++) records.push(await seed({ publishSource: { type: 'api' } }));
    const endId = String(records[2]._id);
    const { context, checkpoint } = createContext({
      chats: { endId, lastId: endId, scanned: 3, total: 3 },
      chatLogs: { endId: null, lastId: null, scanned: 0 }
    });
    const controller = new AbortController();
    context.signal = controller.signal;
    context.reportProgress.mockImplementation(async (progress) => {
      if (progress.key === 'validation' && progress.current === 2) {
        if (mode === 'lease') {
          context.assertActive.mockRejectedValueOnce(new Error('lease lost'));
        } else {
          controller.abort(new Error('runner stopped'));
        }
      }
    });
    await expect(runSmallBatch(context)).rejects.toThrow(
      mode === 'lease' ? 'lease lost' : 'runner stopped'
    );
    expect(checkpoint()).toMatchObject({
      validation: { chats: { lastId: String(records[1]._id), scanned: 2 } }
    });
    expect(
      context.reportProgress.mock.calls.some(
        ([progress]) => progress.key === 'validation' && progress.status === 'succeeded'
      )
    ).toBe(false);
  });

  it('默认流水线启用预取、单次范围读取与外链缓存，健康批次不写空失败快照', async () => {
    const teamId = oid();
    const appId = oid();
    const channel = await MongoOutLink.create({
      teamId,
      appId,
      tmbId: oid(),
      type: 'share',
      shareId: 'pipe-share',
      name: '官网'
    });
    // systemMigrationBatchSize = 2 => backfillBatchSize = 30，写入 35 条触发完整预取两页。
    const chats = [];
    for (let i = 0; i < 35; i++) {
      chats.push(
        await seed({
          chatId: `pipe-${i}`,
          teamId,
          appId,
          source: i % 2 === 0 ? 'share' : 'api',
          ...(i % 2 === 0 ? { shareId: 'pipe-share' } : {})
        })
      );
    }
    const { context, checkpoint } = createContext();
    const chatFind = vi.spyOn(MongoChat.collection, 'find');
    const outlinkFind = vi.spyOn(MongoOutLink, 'find');
    const originalBulk = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    let findCallsWhenFirstWriteStarted = 0;
    const chatWrite = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementation(async (...args) => {
        if (findCallsWhenFirstWriteStarted === 0) {
          findCallsWhenFirstWriteStarted = chatFind.mock.calls.length;
        }
        return originalBulk(...args);
      });
    try {
      expect(await backfillChatPublishSource(context)).toEqual({
        chats: 35,
        chatLogs: 0,
        missingChannelIds: 17
      });
      // 健康批次全程不调用 reportFailedRecords。
      expect(context.reportFailedRecords).not.toHaveBeenCalled();
      // 第一批写入尚未结束前即已发出第二页范围预取读；关闭预取时会退化为 1 次而失败。
      expect(findCallsWhenFirstWriteStarted).toBeGreaterThanOrEqual(2);
      // 主扫描 2 页单次直读 + validation 1 页直读 = 3 次 find（无任何 $in 二次回表）。
      expect(chatFind).toHaveBeenCalledTimes(3);
      // 两页共 18 条 shareId='pipe-share' 仅查 1 次 outlinks。
      expect(outlinkFind).toHaveBeenCalledTimes(1);
      expect(checkpoint()).toMatchObject({
        chats: { scanned: 35, total: 35 },
        validation: { chats: { scanned: 35, missingChannelIds: 17 } }
      });
      expect((await MongoChat.collection.findOne({ _id: chats[0]._id }))?.publishSource).toEqual({
        type: 'share',
        id: channel._id
      });
    } finally {
      chatWrite.mockRestore();
      chatFind.mockRestore();
      outlinkFind.mockRestore();
    }
  });

  it('范围读取期间中止或分片写入首错时停止后续写入，排空在途操作且不推进断点', async () => {
    const seededChats = [];
    for (let i = 0; i < 5; i++) {
      seededChats.push(await seed({ chatId: `abort-chunk-${i}` }));
    }

    // 1. 范围读取期间信号中止，整批不发出任何 bulkWrite 且不保存回填游标。
    const readAbortState = createContext();
    const readAbortController = new AbortController();
    readAbortState.context.signal = readAbortController.signal;
    const origFind = MongoChat.collection.find.bind(MongoChat.collection);
    const findSpy = vi.spyOn(MongoChat.collection, 'find').mockImplementation((...args) => {
      const cursor = origFind(...args);
      if (Object.hasOwn(args[1]?.projection ?? {}, 'source')) {
        const origToArray = cursor.toArray.bind(cursor);
        cursor.toArray = async () => {
          const rows = await origToArray();
          readAbortController.abort(new Error('aborted during range read'));
          return rows;
        };
      }
      return cursor;
    });
    const noWriteSpy = vi.spyOn(MongoChat.collection, 'bulkWrite');
    try {
      await expect(
        backfillChatPublishSource(readAbortState.context, {
          backfillBatchSize: 5,
          writeChunkSize: 2,
          writeConcurrency: { chats: 2 },
          prefetch: false
        })
      ).rejects.toThrow('aborted during range read');
      expect(noWriteSpy).not.toHaveBeenCalled();
      expect(readAbortState.checkpoint()?.chats.lastId).toBeNull();
      expect(await MongoChat.countDocuments({ publishSource: { $exists: true } })).toBe(0);
    } finally {
      findSpy.mockRestore();
      noWriteSpy.mockRestore();
    }

    // 2. 分片并发期间第 1 片抛错、第 2 片挂起，排空后才报错、第 3 片不派发且断点不推进。
    const chunkState = createContext();
    let resolveInFlight!: () => void;
    let markChunk2Entered!: () => void;
    const chunk2Entered = new Promise<void>((resolve) => {
      markChunk2Entered = resolve;
    });
    const inFlightGate = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    const origBulk = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    let bulkCalls = 0;
    const chunkBulkSpy = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementation(async (ops, options) => {
        bulkCalls += 1;
        if (bulkCalls === 1) {
          await chunk2Entered;
          throw new Error('chunk 1 write failed');
        }
        if (bulkCalls === 2) {
          markChunk2Entered();
          await inFlightGate;
        }
        return origBulk(ops, options);
      });

    let settled = false;
    try {
      const runPromise = backfillChatPublishSource(chunkState.context, {
        backfillBatchSize: 5,
        writeChunkSize: 2,
        writeConcurrency: { chats: 2 },
        prefetch: false
      });
      const rejection = runPromise.then(
        () => undefined,
        (error) => {
          settled = true;
          return error;
        }
      );

      await chunk2Entered;
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(chunkBulkSpy).toHaveBeenCalledTimes(2);

      resolveInFlight();
      await expect(runPromise).rejects.toThrow('chunk 1 write failed');
      expect(await rejection).toBeInstanceOf(Error);
      expect(chunkBulkSpy).toHaveBeenCalledTimes(2);
      expect(chunkState.checkpoint()?.chats.lastId).toBeNull();
      expect(chunkState.checkpoint()?.chats.scanned).toBe(0);
    } finally {
      resolveInFlight?.();
      chunkBulkSpy.mockRestore();
    }
    expect(seededChats).toHaveLength(5);
  });
});
