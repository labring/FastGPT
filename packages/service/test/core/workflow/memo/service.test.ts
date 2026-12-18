import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { CHAT_STEP_MEMO_INLINE_MAX_BYTES } from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  buildToolOutputSpillS3Key,
  TOOL_OUTPUT_SPILL_S3_PREFIX
} from '@fastgpt/service/common/s3/sources/toolOutputSpill';
import { deleteChatResourcesBySource } from '@fastgpt/service/core/chat/delete';
import {
  buildStepMemoSpillId,
  ChatStepMemoService,
  chatStepMemoService
} from '@fastgpt/service/core/workflow/memo/service';
import { insertChatDoc } from '@test/utils/chatFixture';

describe('ChatStepMemoService inline, >64KB S3 spill, and chat/app cascade delete', () => {
  it('stores <=64KB inline and spills >64KB via S3ToolOutputSpillSource under tool-spill/ (never chat/)', async () => {
    const teamId = createEntityId();
    const sourceId = createEntityId();
    const chatId = `chat-memo-${Date.now()}`;
    const spillStorage = new Map<string, string>();
    const savedKeys: string[] = [];

    const mockSpillSource = {
      saveSpill: vi.fn(async (params) => {
        const key = buildToolOutputSpillS3Key({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId: params.chatId,
          spillId: params.spillId
        });
        savedKeys.push(key);
        spillStorage.set(key, params.content);
        return {
          spillId: params.spillId,
          toolName: params.toolName,
          callId: params.callId,
          format: params.format,
          byteLength: Buffer.byteLength(params.content, 'utf-8'),
          charLength: params.content.length,
          createdAt: Date.now(),
          expiresAt: Date.now() + (params.ttlMs ?? 86400_000)
        };
      }),
      readSpill: vi.fn(async (params) => {
        const key = buildToolOutputSpillS3Key({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId: params.chatId,
          spillId: params.spillId
        });
        const content = spillStorage.get(key);
        if (content === undefined) {
          return {
            ok: false as const,
            reason: 'not_found_or_expired' as const,
            message: 'missing'
          };
        }
        return {
          ok: true as const,
          content,
          metadata: {
            spillId: params.spillId,
            toolName: 'workflow_step_memo',
            callId: 'memo',
            format: 'json' as const,
            byteLength: Buffer.byteLength(content, 'utf-8'),
            charLength: content.length,
            createdAt: Date.now(),
            expiresAt: Date.now() + 86400_000
          }
        };
      })
    };

    const service = new ChatStepMemoService({
      getSpillSource: () => mockSpillSource
    });

    // 1. <= 64KB 内联写入 Mongo，不触发 S3
    const smallPayload = { answer: 'compact output', score: 0.98 };
    const inlineMemo = await service.saveMemo({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      runId: 'run-spill-test',
      epoch: 1,
      memoKey: 'root::node-small::0',
      inputDigest: 'digest-small',
      payload: smallPayload,
      nodeResponseId: 'nr_small'
    });
    expect(inlineMemo.outputPayload).toEqual(smallPayload);
    expect(inlineMemo.spillRef).toBeUndefined();
    expect(mockSpillSource.saveSpill).not.toHaveBeenCalled();
    expect(await service.loadPayload({ memo: inlineMemo })).toEqual(smallPayload);

    // 2. > 64KB 自动溢出至 S3ToolOutputSpillSource（前缀 tool-spill/，严禁落 chat/）
    const largeText = 'Z'.repeat(CHAT_STEP_MEMO_INLINE_MAX_BYTES + 4096);
    const largePayload = { chunks: [largeText], count: 1 };
    const spilledMemo = await service.saveMemo({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      runId: 'run-spill-test',
      epoch: 1,
      memoKey: 'root::node-large::0',
      inputDigest: 'digest-large',
      payload: largePayload,
      nodeResponseId: 'nr_large'
    });
    expect(spilledMemo.outputPayload).toBeUndefined();
    expect(spilledMemo.spillRef).toBe(
      buildStepMemoSpillId({
        runId: 'run-spill-test',
        memoKey: 'root::node-large::0',
        inputDigest: 'digest-large'
      })
    );
    expect(savedKeys).toHaveLength(1);
    expect(savedKeys[0]!.startsWith(`${TOOL_OUTPUT_SPILL_S3_PREFIX}/`)).toBe(true);
    expect(savedKeys[0]!.startsWith('chat/')).toBe(false);

    // 经 loadPayload 完整还原大对象
    expect(await service.loadPayload({ memo: spilledMemo })).toEqual(largePayload);

    // 模拟 S3 过期缺失与本地 expiresAt 到期时均安全拒绝（返回 null）
    spillStorage.clear();
    expect(await service.loadPayload({ memo: spilledMemo })).toBeNull();
    expect(
      await service.loadPayload({
        memo: { ...inlineMemo, expiresAt: new Date(Date.now() - 1000) }
      })
    ).toBeNull();
  });

  it('cascades chat_step_memos deletion on single chat delete and whole-app delete', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appA = createEntityId();
    const appB = createEntityId();

    await insertChatDoc({
      teamId,
      tmbId,
      appId: appA,
      chatId: 'chat-del-1',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });
    await insertChatDoc({
      teamId,
      tmbId,
      appId: appA,
      chatId: 'chat-del-2',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });
    await insertChatDoc({
      teamId,
      tmbId,
      appId: appB,
      chatId: 'chat-keep-b',
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online
    });

    await chatStepMemoService.saveMemo({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA,
      chatId: 'chat-del-1',
      runId: 'run-del-1',
      epoch: 1,
      memoKey: 'root::n1::0',
      inputDigest: 'd1',
      payload: { ok: 1 }
    });
    await chatStepMemoService.saveMemo({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA,
      chatId: 'chat-del-2',
      runId: 'run-del-2',
      epoch: 1,
      memoKey: 'root::n1::0',
      inputDigest: 'd2',
      payload: { ok: 2 }
    });
    await chatStepMemoService.saveMemo({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appB,
      chatId: 'chat-keep-b',
      runId: 'run-keep-b',
      epoch: 1,
      memoKey: 'root::n1::0',
      inputDigest: 'db',
      payload: { ok: 3 }
    });

    const repo = injectRepo(ChatStepMemoRepoToken);

    // 1. 删除单个会话 chat-del-1：仅清 chat-del-1，保留 chat-del-2 与 appB
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA,
      chatIds: ['chat-del-1']
    });
    expect(await repo.findByRunId({ runId: 'run-del-1' })).toEqual([]);
    expect(await repo.findByRunId({ runId: 'run-del-2' })).toHaveLength(1);
    expect(await repo.findByRunId({ runId: 'run-keep-b' })).toHaveLength(1);

    // 2. 删除整个应用 appA：清空 appA 剩余备忘，保留 appB
    await deleteChatResourcesBySource({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appA
    });
    expect(await repo.findByRunId({ runId: 'run-del-2' })).toEqual([]);
    expect(await repo.findByRunId({ runId: 'run-keep-b' })).toHaveLength(1);
  });
});
