import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { isHttpUrl } from '@fastgpt/global/common/string/url';
import type {
  ChatCompletionContentPartText,
  ChatCompletionMessageParam
} from '@fastgpt/global/core/ai/llm/type';

/** 按对象引用追踪自动生成的音视频附件前置锚点，供生成可复用历史时按来源剥离，避免误删用户原文。 */
const generatedMediaAttachmentAnchorParts = new WeakSet<ChatCompletionContentPartText>();

/**
 * 为经 `file_url` 归一化出站的音视频构造前置身份锚点，并登记生成来源。
 * OpenAI 协议中的 `input_audio` / `video_url` 不带文件名，原生语音模型易把音频内容误判为
 * 用户文字或与 `<system-reminder>` 里的 `<file>` 割裂；前置锚点仅在媒体真实出站时成对插入。
 */
export const buildMediaAttachmentAnchorPart = (
  mediaType: 'audio' | 'video',
  rawName?: string
): ChatCompletionContentPartText => {
  const sanitizedName = rawName
    ?.trim()
    .replace(/[\r\n\]]+/g, ' ')
    .trim();
  const hasDisplayName = Boolean(sanitizedName && !isHttpUrl(sanitizedName));
  const part: ChatCompletionContentPartText = {
    type: 'text',
    text: hasDisplayName ? `[Attached ${mediaType}: ${sanitizedName}]` : `[Attached ${mediaType}]`
  };
  generatedMediaAttachmentAnchorParts.add(part);
  return part;
};

/**
 * 剥离由出站归一化自动生成的音视频附件锚点文本，保留用户原始文本与其他内容块。
 * 用于构造可复用的节点上下文（`completeMessages`），避免下游关闭音视频时残留孤立标记。
 */
export const stripGeneratedMediaAttachmentAnchors = (
  messages: ChatCompletionMessageParam[]
): ChatCompletionMessageParam[] =>
  messages.map((message) => {
    if (
      message.role !== ChatCompletionRequestMessageRoleEnum.User ||
      !Array.isArray(message.content) ||
      !message.content.some(
        (part) => part.type === 'text' && generatedMediaAttachmentAnchorParts.has(part)
      )
    ) {
      return message;
    }

    return {
      ...message,
      content: message.content.filter(
        (part) => !(part.type === 'text' && generatedMediaAttachmentAnchorParts.has(part))
      )
    };
  });
