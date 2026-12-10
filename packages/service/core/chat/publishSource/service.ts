import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  getChatPublishSourceName,
  getChatPublishSourceType
} from '@fastgpt/global/common/chat/publishSource';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import type {
  ChatPublishSourceType,
  ChatPublishSourceResponseType
} from '@fastgpt/global/core/chat/publishSource/type';
import { MongoChat } from '../chatSchema';
import { buildChatSourceQuery, buildChatSourceWriteFields, type ChatSourceParams } from '../source';
import { assertChatPublishSource, resolveCurrentChatPublishSource } from './utils';
import { getChatPublishSourceNames } from './entity';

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
  const sourceQuery = { ...buildChatSourceQuery(params), chatId: params.chatId };
  const now = new Date();
  const $set = {
    ...buildChatSourceWriteFields(params),
    chatId: params.chatId,
    teamId: params.teamId,
    tmbId: params.tmbId,
    publishSource: current,
    source: current.type,
    ...(name ? { sourceName: name } : {}),
    ...(params.outLinkUid !== undefined ? { outLinkUid: params.outLinkUid } : {}),
    updateTime: now,
    hasBeenRead: false
  };
  const $unset = {
    ...(!name ? { sourceName: '' } : {}),
    ...(params.outLinkUid === undefined ? { outLinkUid: '' } : {})
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const chat = await MongoChat.findOne(sourceQuery)
      .select('_id teamId publishSource outLinkUid')
      .lean();
    if (chat) {
      if (String(chat.teamId) !== params.teamId) throw ChatErrEnum.unAuthChat;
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
      const result = await MongoChat.updateOne(
        {
          _id: chat._id,
          teamId: params.teamId,
          ...(guarded
            ? {
                'publishSource.type': chat.publishSource?.type ?? null,
                'publishSource.id': chat.publishSource?.id ?? null,
                outLinkUid: chat.outLinkUid ?? null
              }
            : userGuarded
              ? { outLinkUid: chat.outLinkUid ?? null }
              : {})
        },
        {
          $set: {
            ...$set,
            ...(hasTestSandboxEnabled
              ? { [`metadata.${APP_SANDBOX_ENABLED_CHAT_METADATA_KEY}`]: params.appSandboxEnabled }
              : {})
          },
          $unset
        }
      );
      if (result.matchedCount) return current;
      continue;
    }

    try {
      await MongoChat.create({
        ...$set,
        ...(hasTestSandboxEnabled
          ? { metadata: { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: params.appSandboxEnabled } }
          : {}),
        createTime: now
      });
      return current;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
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
        return ChatSourceSchema.parse(source.type);
      }
      // 合法旧分类只用于兼容查询；无法识别的旧值则明确展示“未知”，不推断真实渠道。
      if (ChatSourceSchema.parse(item.source) === ChatSourceEnum.unknown) {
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
