import { describe, expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoAppChatLog } from '@fastgpt/service/core/app/logs/chatLogsSchema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import {
  backfillPublishSourceBatch,
  backfillPublishSourceRecords,
  createPublishSourceOutLinkCache,
  readPublishSourceBackfillBatch
} from '@/migration/tasks/4180/20261104_backfill_chat_publish_source/service';

const oid = () => new Types.ObjectId();
const seed = async (overrides: Record<string, unknown> = {}) => {
  const record = {
    _id: oid(),
    chatId: String(oid()),
    teamId: oid(),
    appId: oid(),
    source: 'api',
    sourceName: '历史入口',
    ...overrides
  };
  await MongoChat.collection.insertOne(record as any);
  return record;
};

describe('backfillPublishSourceBatch', () => {
  it.each(['chats', 'chatLogs'] as const)(
    '%s 的历史名称及无效来源统一归为 unknown，保留原值且不推断渠道 ID，重放不改结果',
    async (stage) => {
      const collection = stage === 'chats' ? MongoChat.collection : MongoAppChatLog.collection;
      const records = [];
      for (const source of [
        '1111',
        '111',
        'dev',
        '网页读取',
        'lake',
        undefined,
        null,
        '',
        0,
        false,
        { $ne: null },
        ['api']
      ]) {
        const record = {
          _id: oid(),
          teamId: oid(),
          appId: oid(),
          ...(source === undefined ? {} : { source }),
          shareId: 'legacy-channel',
          sourceName: '历史渠道名',
          totalPoints: 4
        };
        await collection.insertOne(record as any);
        records.push(record);
      }
      const channels = vi.spyOn(MongoOutLink, 'find');
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(
            (
              await backfillPublishSourceBatch({
                stage,
                ids: records.map((record) => String(record._id))
              })
            ).size
          ).toBe(0);
          for (const record of records) {
            expect(await collection.findOne({ _id: record._id })).toEqual({
              ...record,
              publishSource: { type: 'unknown' }
            });
          }
        }
        expect(channels).not.toHaveBeenCalled();
      } finally {
        channels.mockRestore();
      }
    }
  );

  it('旧资源类型不阻断来源回填，仅明确归属应用的记录恢复外链 ID，旧值保持不变', async () => {
    const channel = await MongoOutLink.create({
      teamId: oid(),
      appId: oid(),
      tmbId: oid(),
      type: 'share',
      shareId: 'legacy-source-type',
      name: '历史入口'
    });
    const sourceTypes = [
      undefined,
      'app',
      'skillEdit',
      'workflowBuilder',
      'chatAgentHelper',
      null,
      '',
      'legacy-resource',
      false,
      0,
      { $eq: 'app' }
    ];
    const records = await Promise.all(
      sourceTypes.map((sourceType) =>
        seed({
          teamId: channel.teamId,
          appId: channel.appId,
          source: 'share',
          shareId: channel.shareId,
          ...(sourceType === undefined ? {} : { sourceType })
        })
      )
    );

    expect(
      (
        await backfillPublishSourceBatch({
          stage: 'chats',
          ids: records.map((record) => String(record._id))
        })
      ).size
    ).toBe(0);
    for (const [index, record] of records.entries()) {
      expect(await MongoChat.collection.findOne({ _id: record._id })).toEqual({
        ...record,
        publishSource: {
          type: 'share',
          ...(sourceTypes[index] === undefined || sourceTypes[index] === 'app'
            ? { id: channel._id }
            : {})
        }
      });
    }
  });

  it('100 条记录只批量读取和提交一次，不逐条 update，且不改旧字段', async () => {
    const records = await Promise.all(
      Array.from({ length: 100 }, (_, i) => seed({ source: i % 2 ? 'api' : 'online' }))
    );
    const read = vi.spyOn(MongoChat.collection, 'find');
    const write = vi.spyOn(MongoChat.collection, 'bulkWrite');
    const singleWrite = vi.spyOn(MongoChat.collection, 'updateOne');
    try {
      const failures = await backfillPublishSourceBatch({
        stage: 'chats',
        ids: records.map((record) => String(record._id))
      });
      expect(failures.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0][0]).toHaveLength(100);
      expect(singleWrite).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      write.mockRestore();
      singleWrite.mockRestore();
    }
    const migrated = await MongoChat.collection.find({}).sort({ _id: 1 }).toArray();
    for (const record of records) {
      expect(migrated.find((raw) => raw._id.equals(record._id))).toEqual({
        ...record,
        publishSource: { type: record.source }
      });
    }
  });

  it('已有新来源不受旧字段影响；无待回填数据不写库，坏数据按 ID 返回', async () => {
    const existing = await seed({ source: 'unknown', publishSource: { type: 'api', id: oid() } });
    const invalid = await seed({ publishSource: { type: 'invalid' } });
    const invalidLegacy = await seed({ source: '历史渠道名', teamId: null });
    const write = vi.spyOn(MongoChat.collection, 'bulkWrite');
    try {
      expect((await backfillPublishSourceBatch({ stage: 'chats', ids: [] })).size).toBe(0);
      const failures = await backfillPublishSourceBatch({
        stage: 'chats',
        ids: [existing, invalid, invalidLegacy]
          .map((record) => String(record._id))
          .concat(String(oid()))
      });
      expect([...failures.keys()].sort()).toEqual(
        [String(invalid._id), String(invalidLegacy._id)].sort()
      );
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(await MongoChat.collection.findOne({ _id: existing._id })).toEqual(existing);
  });

  it('批量查询外链仍拒绝跨团队、跨应用、重复匹配和类型冲突，不影响有效记录', async () => {
    const record = await seed({ source: 'share', shareId: 'public' });
    const valid = await seed({ source: 'share', shareId: 'valid' });
    const base = {
      teamId: record.teamId,
      appId: record.appId,
      tmbId: oid(),
      shareId: 'public',
      name: '入口'
    };
    const channel = await MongoOutLink.create({ ...base, teamId: oid(), type: 'share' });
    const validChannel = await MongoOutLink.create({
      ...base,
      teamId: valid.teamId,
      appId: valid.appId,
      shareId: 'valid',
      type: 'share'
    });
    const run = () =>
      backfillPublishSourceBatch({
        stage: 'chats',
        ids: [String(record._id), String(valid._id)]
      });
    expect((await run()).get(String(record._id))).toMatchObject({
      message: expect.stringContaining('another team')
    });
    await MongoOutLink.updateOne(
      { _id: channel._id },
      { $set: { teamId: record.teamId, appId: oid() } }
    );
    expect((await run()).get(String(record._id))).toMatchObject({
      message: expect.stringContaining('another team')
    });
    await MongoOutLink.updateOne(
      { _id: channel._id },
      { $set: { appId: record.appId, type: 'feishu' } }
    );
    expect((await run()).get(String(record._id))).toMatchObject({
      message: expect.stringContaining('type does not match')
    });
    await MongoOutLink.updateOne({ _id: channel._id }, { $set: { type: 'share' } });
    await MongoOutLink.create({ ...base, type: 'share' });
    expect((await run()).get(String(record._id))).toMatchObject({
      message: expect.stringContaining('multiple channels')
    });
    expect(
      (await MongoChat.collection.findOne({ _id: record._id }))?.publishSource
    ).toBeUndefined();
    expect((await MongoChat.collection.findOne({ _id: valid._id }))?.publishSource).toEqual({
      type: 'share',
      id: validChannel._id
    });
  });

  it('CAS 冲突整批重读，保留最新来源；未回填项留待重试，物理删除不报错', async () => {
    const current = await seed();
    const changed = await seed();
    const deleted = await seed();
    const stable = await seed();
    const next = { type: 'api', id: oid() };
    const original = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    const read = vi.spyOn(MongoChat.collection, 'find');
    const write = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementationOnce(async (...args) => {
        await MongoChat.collection.updateOne(
          { _id: current._id },
          { $set: { publishSource: next, sourceName: '最新入口' } }
        );
        await MongoChat.collection.updateOne({ _id: changed._id }, { $set: { source: 'online' } });
        await MongoChat.collection.deleteOne({ _id: deleted._id });
        return original(...args);
      });
    try {
      const failures = await backfillPublishSourceBatch({
        stage: 'chats',
        ids: [current, changed, deleted, stable].map((record) => String(record._id))
      });
      expect([...failures.keys()]).toEqual([String(changed._id)]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
    expect(await MongoChat.collection.findOne({ _id: current._id })).toMatchObject({
      publishSource: next,
      sourceName: '最新入口'
    });
    expect(
      (await MongoChat.collection.findOne({ _id: changed._id }))?.publishSource
    ).toBeUndefined();
    expect((await MongoChat.collection.findOne({ _id: stable._id }))?.publishSource).toEqual({
      type: 'api'
    });
    expect(
      (await backfillPublishSourceBatch({ stage: 'chats', ids: [String(changed._id)] })).size
    ).toBe(0);
    expect((await MongoChat.collection.findOne({ _id: changed._id }))?.publishSource).toEqual({
      type: 'online'
    });
  });

  it('统计桶批量写入自身来源，不查询当前外链', async () => {
    const log = {
      _id: oid(),
      teamId: oid(),
      appId: oid(),
      source: 'share',
      sourceType: null,
      shareId: 'public',
      publishSource: null
    };
    await MongoAppChatLog.collection.insertOne(log as any);
    const channels = vi.spyOn(MongoOutLink, 'find');
    const write = vi.spyOn(MongoAppChatLog.collection, 'bulkWrite');
    try {
      expect(
        (await backfillPublishSourceBatch({ stage: 'chatLogs', ids: [String(log._id)] })).size
      ).toBe(0);
      expect(channels).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      channels.mockRestore();
      write.mockRestore();
    }
    expect(await MongoAppChatLog.collection.findOne({ _id: log._id })).toEqual({
      ...log,
      publishSource: { type: 'share' }
    });
  });

  it('主扫描单次范围读取并复用外链缓存，重跑绕过缓存且 CAS 冲突只重读未命中分片', async () => {
    const teamId = oid();
    const appId = oid();
    const channel = await MongoOutLink.create({
      teamId,
      appId,
      tmbId: oid(),
      type: 'share',
      shareId: 'cached-share',
      name: '官网'
    });
    const r1 = await seed({ teamId, appId, source: 'share', shareId: 'cached-share' });
    const r2 = await seed({ teamId, appId, source: 'share', shareId: 'missing-share' });
    const r3 = await seed({ teamId, appId, source: 'share', shareId: 'cached-share' });
    const r4 = await seed({ teamId, appId, source: 'share', shareId: 'missing-share' });
    await seed({ source: 'api' });

    const outLinkCache = createPublishSourceOutLinkCache();
    const outlinkFind = vi.spyOn(MongoOutLink, 'find');
    const chatFind = vi.spyOn(MongoChat.collection, 'find');
    try {
      const page1 = await readPublishSourceBackfillBatch({
        stage: 'chats',
        endId: String(r4._id),
        lastId: null,
        limit: 2
      });
      const page2 = await readPublishSourceBackfillBatch({
        stage: 'chats',
        endId: String(r4._id),
        lastId: String(page1[1]._id),
        limit: 2
      });
      expect(chatFind).toHaveBeenCalledTimes(2);
      expect(
        (await backfillPublishSourceRecords({ stage: 'chats', rawRecords: page1, outLinkCache }))
          .size
      ).toBe(0);
      expect(
        (await backfillPublishSourceRecords({ stage: 'chats', rawRecords: page2, outLinkCache }))
          .size
      ).toBe(0);
      // page1 已查询并缓存 cached-share 与 missing-share（不存在），page2 命中 cached-share 不再查库。
      expect(outlinkFind).toHaveBeenCalledTimes(1);
      expect((await MongoChat.collection.findOne({ _id: r1._id }))?.publishSource).toEqual({
        type: 'share',
        id: channel._id
      });
      expect((await MongoChat.collection.findOne({ _id: r2._id }))?.publishSource).toEqual({
        type: 'share'
      });

      // 分片并发写入下仅 chunk 2 发生 CAS 冲突，校验只重读 chunk 2 的 ID。
      await MongoChat.collection.updateMany({}, { $unset: { publishSource: '' } });
      await MongoChat.collection.updateOne({ _id: r3._id }, { $set: { source: 'online' } });
      const r5 = await seed({
        teamId: oid(),
        appId: oid(),
        source: 'share',
        shareId: 'repaired-share'
      });
      const originalBulk = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
      let chunkIndex = 0;
      const bulkSpy = vi
        .spyOn(MongoChat.collection, 'bulkWrite')
        .mockImplementation(async (ops, options) => {
          chunkIndex += 1;
          if (chunkIndex === 2) {
            await MongoChat.collection.updateOne({ _id: r4._id }, { $set: { source: 'mcp' } });
          }
          return originalBulk(ops, options);
        });
      chatFind.mockClear();
      const failures = await backfillPublishSourceRecords({
        stage: 'chats',
        rawRecords: await readPublishSourceBackfillBatch({
          stage: 'chats',
          endId: String(r4._id),
          lastId: null,
          limit: 4
        }),
        writeChunkSize: 2,
        writeConcurrency: 1
      });
      bulkSpy.mockRestore();
      expect([...failures.keys()]).toEqual([String(r4._id)]);
      // 第 1 次为 range find，第 2 次仅重读 chunk 2 的 2 条 ID（不包含 r1/r2）。
      expect(chatFind).toHaveBeenCalledTimes(2);
      expect(chatFind.mock.calls[1][0]).toEqual({ _id: { $in: [r3._id, r4._id] } });

      // 修复后的外链在 backfillPublishSourceBatch 重试路径直接绕过缓存生效。
      const newChannel = await MongoOutLink.create({
        teamId: r5.teamId,
        appId: r5.appId,
        tmbId: oid(),
        type: 'share',
        shareId: 'repaired-share',
        name: '新渠道'
      });
      expect(
        (await backfillPublishSourceBatch({ stage: 'chats', ids: [String(r5._id)] })).size
      ).toBe(0);
      expect((await MongoChat.collection.findOne({ _id: r5._id }))?.publishSource).toEqual({
        type: 'share',
        id: newChannel._id
      });
    } finally {
      outlinkFind.mockRestore();
      chatFind.mockRestore();
    }
  });

  it('分片并发写入在首错或中止后停止派发后续分片，并等待在途分片排空后再报错', async () => {
    const records = await Promise.all(Array.from({ length: 5 }, () => seed()));
    const ids = records.map((record) => String(record._id));

    // 场景 1：3 片并发 2，第 2 片挂起在途，第 1 片随后失败，验证不会派发第 3 片且排空后再抛错。
    let resolveInFlight!: () => void;
    let markChunk2Entered!: () => void;
    const chunk2Entered = new Promise<void>((resolve) => {
      markChunk2Entered = resolve;
    });
    const inFlightGate = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    const originalBulk = MongoChat.collection.bulkWrite.bind(MongoChat.collection);
    let callCount = 0;
    const bulkSpy = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementation(async (ops, options) => {
        callCount += 1;
        if (callCount === 1) {
          await chunk2Entered;
          throw new Error('chunk-1 failed');
        }
        if (callCount === 2) {
          markChunk2Entered();
          await inFlightGate;
        }
        return originalBulk(ops, options);
      });

    let settled = false;
    try {
      const pending = backfillPublishSourceBatch({
        stage: 'chats',
        ids,
        writeChunkSize: 2,
        writeConcurrency: 2
      });
      const rejection = pending.then(
        () => undefined,
        (error) => {
          settled = true;
          return error;
        }
      );

      await chunk2Entered;
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(bulkSpy).toHaveBeenCalledTimes(2);

      resolveInFlight();
      await expect(pending).rejects.toThrow('chunk-1 failed');
      expect(await rejection).toBeInstanceOf(Error);
      expect(bulkSpy).toHaveBeenCalledTimes(2);
    } finally {
      resolveInFlight?.();
      bulkSpy.mockRestore();
    }

    // 场景 2：重跑路径传入 AbortSignal，第 2 片挂起在途期间第 1 片触发中止，排空后抛中止原因且不派发第 3 片。
    await MongoChat.collection.updateMany({}, { $unset: { publishSource: '' } });
    const controller = new AbortController();
    let resolveAbortInFlight!: () => void;
    let markAbortChunk2Entered!: () => void;
    const abortChunk2Entered = new Promise<void>((resolve) => {
      markAbortChunk2Entered = resolve;
    });
    const abortInFlightGate = new Promise<void>((resolve) => {
      resolveAbortInFlight = resolve;
    });
    let abortCallCount = 0;
    const abortBulkSpy = vi
      .spyOn(MongoChat.collection, 'bulkWrite')
      .mockImplementation(async (ops, options) => {
        abortCallCount += 1;
        if (abortCallCount === 1) {
          await abortChunk2Entered;
          controller.abort(new Error('retry aborted in flight'));
          return originalBulk(ops, options);
        }
        if (abortCallCount === 2) {
          markAbortChunk2Entered();
          await abortInFlightGate;
        }
        return originalBulk(ops, options);
      });

    let abortSettled = false;
    try {
      const pending = backfillPublishSourceBatch({
        stage: 'chats',
        ids,
        writeChunkSize: 2,
        writeConcurrency: 2,
        signal: controller.signal
      });
      const rejection = pending.then(
        () => undefined,
        (error) => {
          abortSettled = true;
          return error;
        }
      );

      await abortChunk2Entered;
      await Promise.resolve();
      expect(abortSettled).toBe(false);
      expect(abortBulkSpy).toHaveBeenCalledTimes(2);

      resolveAbortInFlight();
      await expect(pending).rejects.toThrow('retry aborted in flight');
      expect(await rejection).toBeInstanceOf(Error);
      expect(abortBulkSpy).toHaveBeenCalledTimes(2);
    } finally {
      resolveAbortInFlight?.();
      abortBulkSpy.mockRestore();
    }
  });
});
