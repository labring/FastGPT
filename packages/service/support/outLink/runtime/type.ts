import type { UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { AppFileSelectConfigType } from '@fastgpt/global/core/app/type/config.schema';
import type { OutlinkAppType, OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';

export type OutlinkMessage = {
  chatId: string;
  messageId: string;
  chatUserId: string;
  query: UserChatItemValueItemType[];
  resolveQuery?: (options: OutlinkQueryResolveOptions) => Promise<UserChatItemValueItemType[]>;
};

export type OutlinkQueryResolveOptions = {
  maxFileAmount: number;
  maxBytesPerFile: number;
  fileSelectConfig?: AppFileSelectConfigType;
};

export type OutlinkResponseEvent =
  | { type: 'start' }
  | { type: 'chunk'; content: string }
  | { type: 'done'; content: string }
  | { type: 'error'; content: string };

export type OutlinkResponder = {
  (events: AsyncIterable<OutlinkResponseEvent>): Promise<void>;
  /** Maximum time allowed for handling the start event. Defaults to 30 seconds. */
  startTimeoutMs?: number;
};

export type RunOutlinkRuntimeProps<T extends OutlinkAppType> = {
  outLinkConfig: OutLinkSchemaType<T>;
  message: OutlinkMessage;
  /** 无 HTTP 语言上下文的后台渠道由宿主注入翻译能力。 */
  translateError?: (message: string) => string | Promise<string>;
  respond: OutlinkResponder;
};

export type OutlinkMessageHandleResult = {
  /** `duplicate` 表示消息已持久化且本次没有再次启动平台输出。 */
  status: 'handled' | 'duplicate';
};

export type OutlinkProviderMessageHandler<T extends OutlinkAppType> = (
  context: RunOutlinkRuntimeProps<T>
) => Promise<OutlinkMessageHandleResult>;
