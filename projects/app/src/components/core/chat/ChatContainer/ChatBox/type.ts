import type {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatSourceTarget } from '@/web/core/chat/utils';
import type {
  ChatHistoryItemResSkeletonType,
  ChatItemObjItemType,
  ResponseTagItemType
} from '@fastgpt/global/core/chat/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { UserChatSelectType } from '@fastgpt/global/core/chat/input/type';
import type { ChatInputSubmission } from '@/web/core/chat/inputDraft/useChatInputDraft';

export type UserInputFileItemType = {
  id: string;
  /** 本地上传任务 ID，只用于前端取消、进度写回和删除定位。历史消息可能没有该字段。 */
  uploadId?: string;
  rawFile?: File;
  type: `${ChatFileTypeEnum}`;
  name: string;
  icon: string; // img is base64
  status: 0 | 1; // 0: 待上传，1: 上传中或已成功；是否成功以 url 为准
  url?: string;
  key?: string; // S3 key for the file
  process?: number;
  error?: string;
};

export type ChatBoxInputFormType = {
  input: string;
  files: UserInputFileItemType[]; // global files
  chatStarted: boolean;
  variables: Record<string, any>;
};

export type ChatBoxInputType = {
  text?: string;
  files?: UserInputFileItemType[];
  interactive?: ClientInteractiveCard;
  interruptId?: string;
  interruptAnswers?: WorkflowInterruptAnswerItem[];
  select?: UserChatSelectType;
  hideInUI?: boolean;
  /** 发送后是否清空输入框；默认不清空，只有主输入框确认发送等占用输入框内容的场景显式设为 true。 */
  clearInput?: boolean;
};

export type SendPromptFnType = (
  e: ChatBoxInputType & {
    autoTTSResponse?: boolean;
    history?: ChatSiteItemType[];
    /** 异步取消未决交互前已提前捕获的输入快照，避免等待期间用户补充编辑被误清。 */
    submittedInput?: ChatInputSubmission;
  }
) => Promise<void> | void;

export type ChatGenerateStatusChangePayload = {
  sourceTarget: ChatSourceTarget;
  chatId: string;
  status: ChatGenerateStatusEnum;
  hasBeenRead?: boolean;
  title?: string;
};

export type ChatGenerateStatusChangeHandler = (data: ChatGenerateStatusChangePayload) => void;

export type ChatGeneratingConflictRecovery = {
  /** 服务端明确返回的当前 AI 消息 ID，可能已在客户端记录中。 */
  responseChatItemId?: string;
  previousAiDataId?: string;
  canReusePreviousAi: boolean;
};

export type ChatStreamDisconnectRecovery = {
  /** 断流瞬间对应的当前 AI 消息 ID，用于切往 `/resume` 后对齐并清泡重放。 */
  responseChatItemId: string;
};

export type ComponentRef = {
  restartChat: () => void;
  scrollToBottom: (behavior?: 'smooth' | 'auto') => void;
  focusInput: () => void;
};

type OmitResponseData<T> = T extends unknown ? Omit<T, 'responseData'> : never;

// Frontend type
export type ChatSiteItemType = OmitResponseData<ChatItemObjItemType> & {
  _id?: string;
  /** @deprecated 聊天业务统一使用 dataId，仅兼容旧消息对象。 */
  id?: string;
  dataId: string;
  status: `${ChatStatusEnum}`;
  moduleName?: string;
  ttsBuffer?: Uint8Array;
  responseData?: ChatHistoryItemResSkeletonType[];
  time?: Date;
  durationSeconds?: number;
  errorMsg?: string;
  deleteTime?: Date | null;
  collapseTop?: {
    count: number;
    dataIds: string[];
    isExpanded: boolean;
  };
  collapseBottom?: {
    count: number;
    dataIds: string[];
    isExpanded: boolean;
  };
} & ChatBoxInputType &
  ResponseTagItemType;
