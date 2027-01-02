import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  getChatPublishSourceName,
  getChatPublishSourceType
} from '@fastgpt/global/common/chat/publishSource';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import type {
  ChatPublishSourceType,
  ChatPublishSourceResponseType
} from '@fastgpt/global/core/chat/publishSource/type';
import type { ChatSourceParams } from '../source';
import { assertChatPublishSource, resolveCurrentChatPublishSource } from './utils';
import { getChatPublishSourceNames } from './entity';

export type PublishSourceOwnershipState = 'owned' | 'unconfirmed' | 'lost';

/**
 * preChat 的唯一来源写入点，调用方须先获取运行租约并完成资源鉴权。
 * 分享/MCP 在条件更新中复核旧来源；Mongo 唯一键冲突或快照变更时重读，不将其当成新会话。
 * 整体替换来源并显式清除失效兼容字段，尾部保存不得再次写入这些字段。
 */
export const updateChatPublishSource = async (
  params: ChatSourceParams & {
    chatId: string;
    teamId: string;
    tmbId: string;
    source: string;
    publishSource?: ChatPublishSourceType;
    sourceName?: string;
    outLinkUid?: string;
    appSandboxEnabled?: boolean;
    /** 可选：服务端写时落盘的不可变沙盒运行主体 ID（写入 `chats.metadata.sandboxUserId`）。 */
    sandboxUserId?: string;
    /** 可选：preChatRound 持租预锚定的本轮运行 ID（写入 chats `{ genRunId, genEpoch: 0, genFinalized: false }`）。 */
    genRunId?: string;
    /** 可选：读快照后、写入与 CAS 冲突重试前复核调用方仍持有本轮生成租约，失租或降级未确认遇他轮未终结锚点时中止。 */
    verifyOwnership?: () => Promise<PublishSourceOwnershipState> | PublishSourceOwnershipState;
  }
) => {
  const current = resolveCurrentChatPublishSource(params);
  const name = current.id ? getChatPublishSourceName({ name: params.sourceName }) : undefined;
  const guarded =
    current.type === ChatSourceEnum.share ||
    current.type === ChatSourceEnum.mcp ||
    current.type === ChatSourceEnum.mcpPublish;
  const apiRequest = current.type === ChatSourceEnum.api;
  const hasTestSandboxEnabled =
    current.type === ChatSourceEnum.test && typeof params.appSandboxEnabled === 'boolean';
  const sourceId = String(params.sourceId);
  const chatRepo = injectRepo(ChatRepoToken);
  const now = new Date();
  const baseWriteData = {
    sourceType: params.sourceType,
    sourceId,
    chatId: params.chatId,
    teamId: params.teamId,
    tmbId: params.tmbId,
    publishSource: current,
    source: current.type,
    ...(name ? { sourceName: name } : {}),
    ...(params.outLinkUid !== undefined ? { outLinkUid: params.outLinkUid } : {}),
    ...(hasTestSandboxEnabled ? { appSandboxEnabled: params.appSandboxEnabled } : {}),
    ...(params.sandboxUserId ? { sandboxUserId: params.sandboxUserId } : {}),
    ...(params.genRunId !== undefined ? { genRunId: params.genRunId } : {}),
    now
  };

  type ChatGenGuard = { genRunId?: string; genEpoch?: number; genFinalized?: boolean };

  let previousGenerationSnapshot:
    | { seen: true; genRunId?: string; genEpoch?: number }
    | { seen: false } = { seen: false };

  const hasOtherUnfinalizedRun = (chat: ChatGenGuard | null | undefined): boolean =>
    Boolean(
      params.genRunId !== undefined &&
      chat?.genFinalized === false &&
      chat.genRunId &&
      chat.genRunId !== params.genRunId
    );

  const isConflictingActiveRun = (chat: ChatGenGuard): boolean =>
    Boolean(
      hasOtherUnfinalizedRun(chat) &&
      previousGenerationSnapshot.seen &&
      (chat.genRunId !== previousGenerationSnapshot.genRunId ||
        chat.genEpoch !== previousGenerationSnapshot.genEpoch)
    );

  const assertStillOwned = async (chat: ChatGenGuard | null | undefined) => {
    if (!params.verifyOwnership) return;
    const ownership = await params.verifyOwnership();
    // 失租立即中止；Redis 降级未确认租约（unconfirmed）绝不覆盖他轮未终结锚点（含 attempt 0）。
    if (ownership === 'lost' || (ownership === 'unconfirmed' && hasOtherUnfinalizedRun(chat))) {
      throw ChatErrEnum.chatIsGenerating;
    }
  };

  const verifyPostConflictLatest = async () => {
    const latest = await chatRepo.findPublishSourceGuardBySourceChatId({
      sourceType: params.sourceType,
      sourceId,
      chatId: params.chatId
    });
    if (latest && latest.teamId !== params.teamId) throw ChatErrEnum.unAuthChat;
    await assertStillOwned(latest);
    if (latest && isConflictingActiveRun(latest)) throw ChatErrEnum.chatIsGenerating;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const chat = await chatRepo.findPublishSourceGuardBySourceChatId({
      sourceType: params.sourceType,
      sourceId,
      chatId: params.chatId
    });
    if (chat) {
      if (chat.teamId !== params.teamId) throw ChatErrEnum.unAuthChat;
      assertChatPublishSource({ previous: chat.publishSource, current });
      // API 会话使用者首次绑定后不可更换；即使漏传或换入口，也不能清除已有绑定。
      const userGuarded = apiRequest || chat.publishSource?.type === ChatSourceEnum.api;
      // 空字符串与缺失都属于旧协议的默认身份，非空使用者始终精确比较。
      if (
        (current.type === ChatSourceEnum.share || userGuarded) &&
        (chat.outLinkUid || undefined) !== (params.outLinkUid || undefined)
      ) {
        throw ChatErrEnum.unAuthChat;
      }
      // 长会话硬删期间保留旧逻辑键，避免新一轮消息写入正在清理的子表。
      if (chat.cleanupId) throw ChatErrEnum.chatIsGenerating;
      if (isConflictingActiveRun(chat)) throw ChatErrEnum.chatIsGenerating;

      // 读快照之后、CAS 写入之前复核租约归属；确认持租（owned）在首轮仍允许接管历史已失租遗留会话。
      await assertStillOwned(chat);

      previousGenerationSnapshot = {
        seen: true,
        genRunId: chat.genRunId,
        genEpoch: chat.genEpoch
      };
      const expectedGeneration =
        params.genRunId !== undefined
          ? {
              ...(chat.genRunId !== undefined ? { genRunId: chat.genRunId } : {}),
              ...(chat.genEpoch !== undefined ? { genEpoch: chat.genEpoch } : {}),
              ...(chat.genFinalized !== undefined ? { genFinalized: chat.genFinalized } : {})
            }
          : undefined;
      const matched = await chatRepo.compareAndSetPublishSource({
        data: {
          ...baseWriteData,
          id: chat._id,
          guardMode: guarded ? 'publishSourceAndUser' : userGuarded ? 'userOnly' : 'none',
          ...(guarded
            ? {
                expectedPublishSource: chat.publishSource,
                expectedOutLinkUid: chat.outLinkUid
              }
            : userGuarded
              ? { expectedOutLinkUid: chat.outLinkUid }
              : {}),
          ...(expectedGeneration !== undefined ? { expectedGeneration } : {})
        }
      });
      if (matched) return current;
      if (params.genRunId !== undefined) await verifyPostConflictLatest();
      continue;
    }

    await assertStillOwned(null);
    try {
      await chatRepo.createPublishSourceChat({ data: baseWriteData });
      return current;
    } catch (error) {
      if (!isDbUniqueConflictError(error)) throw error;
      if (params.genRunId !== undefined) {
        previousGenerationSnapshot = { seen: true };
        await verifyPostConflictLatest();
      }
      // 新会话在读与创建之间已被另一请求写入，下一轮须按真实旧来源重新检查。
    }
  }
  throw ChatErrEnum.unAuthChat;
};

/** 分页或固定导出批次之后统一归类未知来源并扩展渠道名，列表与 CSV 共用，不回写业务数据。 */
export const extendChatPublishSources = async <
  T extends {
    publishSource?: Partial<ChatPublishSourceType> | null;
    sourceName?: string | null;
    source?: string | null;
  }
>({
  list,
  teamId,
  appId
}: {
  list: T[];
  teamId: string;
  appId: string;
}): Promise<(Omit<T, 'publishSource'> & { publishSource?: ChatPublishSourceResponseType })[]> => {
  const names = await getChatPublishSourceNames({
    teamId,
    appId,
    sources: list.flatMap((item) => (item.publishSource ? [item.publishSource] : []))
  });
  return list.map((item) => {
    const source = item.publishSource;
    const type = (() => {
      if (source?.type !== undefined && source?.type !== null) {
        return ChatSourceReadSchema.parse(source.type);
      }
      // 合法旧分类只用于兼容查询；无法识别的旧值则明确展示“未知”，不推断真实渠道。
      if (ChatSourceReadSchema.parse(item.source) === ChatSourceEnum.unknown) {
        return ChatSourceEnum.unknown;
      }
    })();
    const name = getChatPublishSourceName({
      type: type ?? getChatPublishSourceType(item),
      name: source?.id ? names.get(`${source.type}:${source.id}`) : undefined,
      sourceName: item.sourceName
    });
    return {
      ...item,
      sourceName: name,
      publishSource:
        source || name || type
          ? {
              ...(type ? { type } : {}),
              ...(source?.id ? { id: String(source.id) } : {}),
              ...(name ? { name } : {})
            }
          : undefined
    };
  });
};
