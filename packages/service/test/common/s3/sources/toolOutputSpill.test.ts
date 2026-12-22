import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum, NO_RECORD_CHAT_ID } from '@fastgpt/global/core/chat/constants';

const {
  extendExpirationUpsertMock,
  findKeysByPrefixMock,
  scheduleS3DeletionMock,
  uploadObjectMock,
  getFileStreamMock
} = vi.hoisted(() => ({
  extendExpirationUpsertMock: vi.fn(),
  findKeysByPrefixMock: vi.fn(),
  scheduleS3DeletionMock: vi.fn(),
  uploadObjectMock: vi.fn(),
  getFileStreamMock: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: vi.fn(() => ({
    extendExpirationUpsert: extendExpirationUpsertMock,
    findKeysByPrefix: findKeysByPrefixMock
  }))
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>()),
  scheduleS3Deletion: scheduleS3DeletionMock
}));

vi.mock('@fastgpt/service/common/s3/buckets/private', () => {
  class MockS3PrivateBucket {
    bucketName = 'private';
    client = {
      uploadObject: uploadObjectMock
    };
    getFileStream = getFileStreamMock;
  }
  return {
    S3PrivateBucket: MockS3PrivateBucket
  };
});

import {
  S3ToolOutputSpillSource,
  buildToolOutputSpillS3Key,
  createScopedToolOutputSpillStore
} from '@fastgpt/service/common/s3/sources/toolOutputSpill';
import { isAuthorizedChatFileS3Key } from '@fastgpt/service/common/s3/sources/chat/key';

describe('S3ToolOutputSpillSource & Scoped Dual-Track Store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses isolated tool-spill/ prefix that is rejected by chat file download authorization', () => {
    const key = buildToolOutputSpillS3Key({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });

    expect(key).toBe('tool-spill/app/app-1/chat-1/sp_0123456789abcdef01234567.json.gz');
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(false);
  });

  it('writes TTL before S3 upload, round-trips gzipped Unicode JSON envelope in 1 GET, and enforces tenant/object-presence boundaries', async () => {
    const callOrder: string[] = [];
    let uploadedBuffer: Buffer | undefined;

    extendExpirationUpsertMock.mockImplementation(async () => {
      callOrder.push('ttl');
    });
    uploadObjectMock.mockImplementation(async ({ body, contentType }) => {
      callOrder.push('upload');
      expect(contentType).toBe('application/gzip');
      uploadedBuffer = body as Buffer;
    });
    getFileStreamMock.mockImplementation(async () => {
      if (!uploadedBuffer) return null;
      return Readable.from(uploadedBuffer);
    });

    const source = new S3ToolOutputSpillSource();
    const fixedNow = 1_700_000_000_000;
    const rawContent = JSON.stringify({ tickets: [{ id: 'T-300', title: '中文工单详情' }] });

    const ref = await source.saveSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567',
      toolName: '工单查询工具',
      callId: 'call_1',
      format: 'json',
      content: rawContent,
      ttlMs: 60_000,
      now: () => fixedNow
    });

    expect(callOrder).toEqual(['ttl', 'upload']);
    expect(ref.toolName).toBe('工单查询工具');
    expect(ref.expiresAt).toBe(fixedNow + 60_000);

    // Authorized read succeeds in exactly 1 S3 GET.
    const okRead = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(okRead.ok).toBe(true);
    if (okRead.ok) {
      expect(okRead.content).toBe(rawContent);
      expect(okRead.metadata.toolName).toBe('工单查询工具');
    }
    expect(getFileStreamMock).toHaveBeenCalledTimes(1);

    // Cross-team isolation fails closed.
    const crossTeam = await source.readSpill({
      teamId: 'team-B',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(crossTeam).toMatchObject({ ok: false, reason: 'not_found_or_expired' });

    // Even past planned TTL (fixedNow + 60s < Date.now()), an existing S3 object remains readable
    // for the authorized tenant/session until s3_ttls garbage collection actually removes it.
    const pastTtlStillPresent = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(pastTtlStillPresent.ok).toBe(true);
    if (pastTtlStillPresent.ok) {
      expect(pastTtlStillPresent.content).toBe(rawContent);
    }

    // Once S3 TTL garbage collection removes the object, reading returns not_found_or_expired.
    uploadedBuffer = undefined;
    const afterGc = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(afterGc).toMatchObject({ ok: false, reason: 'not_found_or_expired' });
  });

  it('schedules whole-source prefix deletion and single-chat exact-key deletions cleanly', async () => {
    const source = new S3ToolOutputSpillSource();
    await source.scheduleDeletionByPrefix({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    });
    expect(scheduleS3DeletionMock).toHaveBeenCalledWith({
      bucketName: 'private',
      prefix: 'tool-spill/app/app-1/',
      delayMs: 0,
      tx: undefined
    });

    const key1 = buildToolOutputSpillS3Key({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'wechat-fixed-chat',
      spillId: 'sp_0123456789abcdef01234567'
    });
    const key2 = buildToolOutputSpillS3Key({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'wechat-fixed-chat',
      spillId: 'sp_fedcba9876543210fedcba98'
    });
    await source.scheduleDeletionByKeys({
      keys: [key1, key2, key1]
    });
    expect(scheduleS3DeletionMock).toHaveBeenLastCalledWith({
      bucketName: 'private',
      keys: [key1, key2],
      delayMs: 0,
      tx: undefined
    });

    // 单独读取快照页时不提前登记删除，也不消费下一页。
    scheduleS3DeletionMock.mockClear();
    findKeysByPrefixMock
      .mockResolvedValueOnce({
        keys: [key1],
        nextAfterKey: key1
      })
      .mockResolvedValueOnce({
        keys: [key2]
      });

    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatIds: ['wechat-fixed-chat', 'wechat-fixed-chat']
    };
    const first = await source.listDeletionKeysForChats(scope);
    expect(first).toEqual({ keys: [key1], nextAfterKey: key1 });
    expect(
      await source.listDeletionKeysForChats({ ...scope, afterKey: first.nextAfterKey })
    ).toEqual({ keys: [key2] });

    expect(findKeysByPrefixMock).toHaveBeenCalledTimes(2);
    expect(findKeysByPrefixMock).toHaveBeenNthCalledWith(1, {
      bucketName: 'private',
      prefix: ['tool-spill/app/app-1/wechat-fixed-chat/'],
      limit: 500,
      tx: undefined
    });
    expect(findKeysByPrefixMock).toHaveBeenNthCalledWith(2, {
      bucketName: 'private',
      prefix: ['tool-spill/app/app-1/wechat-fixed-chat/'],
      afterKey: key1,
      limit: 500,
      tx: undefined
    });
    expect(scheduleS3DeletionMock).not.toHaveBeenCalled();
  });

  it('switches cleanly between in-memory ephemeral store (no chatId) and S3 store (with chatId) and enforces quotas', async () => {
    const ephemeralStore = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    });
    const ephemeralSave = await ephemeralStore.save({
      content: 'hello world',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    expect(ephemeralSave.ok).toBe(true);
    expect(uploadObjectMock).not.toHaveBeenCalled();

    const s3Source = new S3ToolOutputSpillSource();
    const persistedStore = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      maxCount: 1,
      s3Source
    });

    const first = await persistedStore.save({
      content: 'payload 1',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    expect(first.ok).toBe(true);
    expect(uploadObjectMock).toHaveBeenCalledTimes(1);

    // Identical callId + content hits dedupe without re-uploading or consuming extra quota.
    const deduped = await persistedStore.save({
      content: 'payload 1',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    expect(deduped.ok).toBe(true);
    expect(uploadObjectMock).toHaveBeenCalledTimes(1);

    // Second distinct item exceeds maxCount: 1.
    const overQuota = await persistedStore.save({
      content: 'payload 2',
      toolName: 't2',
      callId: 'c2',
      format: 'text'
    });
    expect(overQuota).toMatchObject({ ok: false, reason: 'quota_exceeded' });
  });

  it('classifies S3 NoSuchKey / 404 throws as not_found_or_expired instead of read_failed', async () => {
    const source = new S3ToolOutputSpillSource();
    getFileStreamMock.mockRejectedValueOnce(
      Object.assign(new Error('The specified key does not exist.'), {
        code: 'NoSuchKey',
        statusCode: 404
      })
    );

    const missingResult = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(missingResult).toMatchObject({
      ok: false,
      reason: 'not_found_or_expired'
    });

    getFileStreamMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    const ioFailureResult = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId: 'sp_0123456789abcdef01234567'
    });
    expect(ioFailureResult).toMatchObject({
      ok: false,
      reason: 'read_failed'
    });
  });

  it('cold-reads high-escape structured JSON snapshots near maxBytes without ERR_BUFFER_TOO_LARGE', async () => {
    const source = new S3ToolOutputSpillSource();
    const maxBytes = 1024 * 1024;
    const structuredContent = JSON.stringify(
      Array.from({ length: 30_000 }, (_, i) => ({ k: `v${i}`, a: 'x', b: 'y' }))
    );
    expect(Buffer.byteLength(structuredContent, 'utf-8')).toBeLessThanOrEqual(maxBytes);
    expect(Buffer.byteLength(structuredContent, 'utf-8')).toBeGreaterThan(maxBytes * 0.85);

    const fixedNow = 1_750_000_000_000;
    const spillId = 'sp_abcdef0123456789abcdef01';
    await source.saveSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId,
      toolName: 'list_records',
      callId: 'c1',
      format: 'json',
      content: structuredContent,
      maxBytes,
      ttlMs: 60_000,
      now: () => fixedNow
    });

    const coldRead = await source.readSpill({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      spillId,
      maxBytes
    });
    expect(coldRead.ok).toBe(true);
    if (coldRead.ok) {
      expect(coldRead.content).toBe(structuredContent);
    }
  });

  it('pre-reserves quota atomically under concurrent writes, deduplicates in-flight writes, and releases quota on failure', async () => {
    let releaseFirstUpload!: () => void;
    const firstUploadGate = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });
    let uploadCalls = 0;

    const slowSource: Pick<S3ToolOutputSpillSource, 'saveSpill' | 'readSpill'> = {
      saveSpill: vi.fn(async (params) => {
        uploadCalls++;
        if (uploadCalls === 1) {
          await firstUploadGate;
        }
        return {
          spillId: params.spillId,
          toolName: params.toolName,
          callId: params.callId,
          format: params.format,
          byteLength: Buffer.byteLength(params.content, 'utf-8'),
          charLength: params.content.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000
        };
      }),
      readSpill: vi.fn()
    };

    const store = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      maxCount: 1,
      s3Source: slowSource
    });

    const p1 = store.save({ content: 'payload-A', toolName: 't1', callId: 'c1', format: 'text' });
    const p1Dup = store.save({
      content: 'payload-A',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    const p2 = store.save({ content: 'payload-B', toolName: 't2', callId: 'c2', format: 'text' });

    releaseFirstUpload();
    const [r1, r1Dup, r2] = await Promise.all([p1, p1Dup, p2]);

    expect(r1.ok).toBe(true);
    expect(r1Dup.ok).toBe(true);
    expect(r2).toMatchObject({ ok: false, reason: 'quota_exceeded' });
    expect(slowSource.saveSpill).toHaveBeenCalledTimes(1);

    const flakySource: Pick<S3ToolOutputSpillSource, 'saveSpill' | 'readSpill'> = {
      saveSpill: vi
        .fn()
        .mockRejectedValueOnce(new Error('transient s3 error'))
        .mockImplementationOnce(async (params) => ({
          spillId: params.spillId,
          toolName: params.toolName,
          callId: params.callId,
          format: params.format,
          byteLength: Buffer.byteLength(params.content, 'utf-8'),
          charLength: params.content.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000
        })),
      readSpill: vi.fn()
    };
    const retryStore = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      maxCount: 1,
      s3Source: flakySource
    });

    const failed = await retryStore.save({
      content: 'first-fail',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    expect(failed).toMatchObject({ ok: false, reason: 'save_failed' });
    const recovered = await retryStore.save({
      content: 'second-ok',
      toolName: 't2',
      callId: 'c2',
      format: 'text'
    });
    expect(recovered.ok).toBe(true);
  });

  it('propagates abort signal to S3 uploadObject while keeping registered TTL and isolates reusable chatId generations', async () => {
    const controller = new AbortController();
    uploadObjectMock.mockImplementationOnce(async (params: { abortSignal?: AbortSignal }) => {
      expect(params.abortSignal).toBe(controller.signal);
      controller.abort();
      const abortErr = new Error('Upload aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    });

    const source = new S3ToolOutputSpillSource();
    const store = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'wechat-fixed-id',
      signal: controller.signal,
      s3Source: source
    });

    const abortedSave = await store.save({
      content: 'large payload being uploaded',
      toolName: 't1',
      callId: 'c1',
      format: 'text'
    });
    expect(abortedSave).toMatchObject({ ok: false, reason: 'save_failed' });
    expect(extendExpirationUpsertMock).toHaveBeenCalledTimes(1);

    const run1Store = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'wechat-fixed-id',
      s3Source: source
    });
    const run2Store = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'wechat-fixed-id',
      s3Source: source
    });

    const s1 = await run1Store.save({
      content: 'same content across recreated chat',
      toolName: 'search',
      callId: 'call_0',
      format: 'text'
    });
    const s2 = await run2Store.save({
      content: 'same content across recreated chat',
      toolName: 'search',
      callId: 'call_0',
      format: 'text'
    });
    expect(s1.ok && s2.ok).toBe(true);
    if (s1.ok && s2.ok) {
      expect(s1.ref.spillId).not.toBe(s2.ref.spillId);
    }
  });

  it('falls back to in-memory store for stateless NO_RECORD_HISTORIES chatId without touching S3 or s3_ttls', async () => {
    const source = new S3ToolOutputSpillSource();
    const store = createScopedToolOutputSpillStore({
      teamId: 'team-A',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: NO_RECORD_CHAT_ID,
      s3Source: source
    });

    const saved = await store.save({
      content: '{"secret":"MEM_SPILL_NEEDLE_stateless"}',
      toolName: 'list_tickets',
      callId: 'call_stateless_1',
      format: 'json'
    });
    expect(saved.ok).toBe(true);
    expect(uploadObjectMock).not.toHaveBeenCalled();
    expect(extendExpirationUpsertMock).not.toHaveBeenCalled();

    if (saved.ok) {
      const read = await store.read(saved.ref.spillId);
      expect(read).toMatchObject({
        ok: true,
        content: '{"secret":"MEM_SPILL_NEEDLE_stateless"}'
      });
      expect(getFileStreamMock).not.toHaveBeenCalled();
    }
  });
});
