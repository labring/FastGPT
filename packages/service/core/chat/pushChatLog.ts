import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { getChatPublishSourceType } from '@fastgpt/global/common/chat/publishSource';
import { axiosWithoutSSRF } from '../../common/api/axios';
import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { getLogger, LogCategories } from '../../common/logger';
import { serviceEnv } from '../../env';
import { getChatItemResponseData } from './nodeResponseStorage';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const logger = getLogger(LogCategories.MODULE.CHAT.RECORD);

export type Metadata = {
  [key: string]: {
    label: string;
    value: string;
  };
};

export const pushChatLog = ({
  chatId,
  chatItemIdHuman,
  chatItemIdAi,
  appId,
  metadata
}: {
  chatId: string;
  chatItemIdHuman: string;
  chatItemIdAi: string;
  appId: string;
  metadata?: Metadata;
}) => {
  const interval = serviceEnv.CHAT_LOG_INTERVAL;
  const url = serviceEnv.CHAT_LOG_URL;
  if (interval && interval > 0 && url) {
    logger.debug('Chat log push scheduled', {
      intervalMs: interval,
      appId,
      chatItemIdHuman,
      chatItemIdAi
    });
    setTimeout(() => {
      pushChatLogInternal({ chatId, chatItemIdHuman, chatItemIdAi, appId, url, metadata });
    }, interval);
  }
};

type ChatLog = {
  title: string;
  feedback: 'like' | 'dislike' | null;
  chatItemId: string;
  uid: string;
  question: string;
  answer: string;
  chatId: string;
  responseTime: number;
  metadata: string;
  sourceName: string;
  createdAt: number;
  sourceId: string;
};

const pushChatLogInternal = async ({
  chatId,
  chatItemIdHuman,
  chatItemIdAi,
  appId,
  url,
  metadata
}: {
  chatId: string;
  chatItemIdHuman: string;
  chatItemIdAi: string;
  appId: string;
  url: string;
  metadata?: Metadata;
}) => {
  try {
    const chatItemRepo = injectRepo(ChatItemRepoToken);
    const [chatItemHuman, chatItemAi] = await Promise.all([
      chatItemRepo.findLogPushItemById({ id: chatItemIdHuman }),
      chatItemRepo.findLogPushItemById({ id: chatItemIdAi })
    ]);

    if (!chatItemHuman || !chatItemAi) {
      return;
    }

    const chat = await injectRepo(ChatRepoToken).findLogPushBySourceChatId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId
    });

    if (!chat) {
      return;
    }

    const metadataString = JSON.stringify(metadata ?? {});

    const uid = chat.outLinkUid || chat.tmbId || '';
    const humanValues = chatItemHuman.value as UserChatItemType['value'];
    const aiValues = chatItemAi.value as AIChatItemType['value'];
    // Pop last two items
    const question = humanValues
      .map((item) => {
        if (item.text) {
          return item.text?.content;
        } else if (item.file) {
          if (item.file?.type === 'image') {
            return `![${item.file?.name}](${item.file?.url})`;
          }
          return `[${item.file?.name}](${item.file?.url})`;
        }
        return '';
      })
      .join('\n');
    const answer = aiValues
      .map((item) => {
        const text: (string | string[])[] = [];
        if (item.text?.content) {
          text.push(item.text?.content);
        }
        if (item.tools) {
          text.push(
            item.tools.map(
              (tool) =>
                `\`\`\`json
${JSON.stringify(
  {
    name: tool.toolName,
    params: tool.params,
    response: tool.response
  },
  null,
  2
)}
\`\`\``
            )
          );
        }
        if (item.interactive) {
          text.push(`\`\`\`json
${JSON.stringify(item.interactive, null, 2)}
            \`\`\``);
        }
        return text.join('\n');
      })
      .join('\n');

    if (!question || !answer) {
      logger.error('Chat log push payload is empty', {
        chatId,
        question: chatItemHuman.value,
        answer: chatItemAi.value
      });
      return;
    }

    // 优先直读 chatitems.durationSeconds 避免日志推送放大读 chat_item_responses 与 S3；历史缺失时回退聚合。
    const responseTime =
      typeof chatItemAi.durationSeconds === 'number' && Number.isFinite(chatItemAi.durationSeconds)
        ? chatItemAi.durationSeconds
        : (
            await getChatItemResponseData({
              sourceType: ChatSourceTypeEnum.app,
              sourceId: appId,
              chatId,
              chatItemDataId: chatItemAi.dataId ?? ''
            })
          ).reduce((acc, item) => acc + (item?.runningTime ?? 0), 0) || 0;

    const sourceIdPrefix = serviceEnv.CHAT_LOG_SOURCE_ID_PREFIX;

    const chatLog: ChatLog = {
      title: chat.title ?? '',
      feedback: (() => {
        if (chatItemAi.userGoodFeedback) {
          return 'like';
        } else if (chatItemAi.userBadFeedback) {
          return 'dislike';
        } else {
          return null;
        }
      })(),
      chatItemId: `${chatItemIdHuman},${chatItemIdAi}`,
      uid,
      question,
      answer,
      chatId,
      responseTime: responseTime * 1000,
      metadata: metadataString,
      sourceName: getChatPublishSourceType(chat) ?? '-',
      createdAt: chatItemAi.time ? chatItemAi.time.getTime() : Number.NaN,
      sourceId: `${sourceIdPrefix}${appId}`
    };
    // CHAT_LOG_URL 由部署方配置，可能指向内网日志服务，不使用 SSRF 拦截器。
    await axiosWithoutSSRF.post(`${url}/api/chat/push`, chatLog);
  } catch (e) {
    logger.error('Chat log push failed', { chatId, error: e });
  }
};
