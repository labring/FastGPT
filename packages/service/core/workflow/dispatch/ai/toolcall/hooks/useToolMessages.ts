import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  getSystemPrompt_ChatItemType,
  runtimePrompt2ChatsValue
} from '@fastgpt/global/core/chat/adapt';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { SANDBOX_USER_FILES_PATH } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  allocateSandboxInputFiles,
  buildSandboxInputFileScopeKey,
  getSandboxInputFileNameAllocation
} from '../../../../../ai/sandbox/utils';
import { getWorkflowContext } from '../../../context';
import {
  rewriteWorkflowAIHistoryMessageWithFiles,
  rewriteWorkflowAIUserMessageWithFiles
} from '../../fileContext';
import type { DispatchToolModuleProps, FileInputType } from '../type';

export const useToolMessages = async ({
  defaultSystemPrompt,
  systemPrompt,
  chatHistories,
  responseChatItemId,
  userChatInput,
  fileLinks,
  parseHistoryFiles,
  isInteractiveResume = false,
  useSandbox
}: {
  defaultSystemPrompt?: string;
  systemPrompt?: string;
  chatHistories: ChatItemMiniType[];
  responseChatItemId?: string;
  userChatInput: string;
  fileLinks?: string[];
  parseHistoryFiles: boolean;
  isInteractiveResume?: boolean;
  chatConfig: DispatchToolModuleProps['chatConfig'];
  useSandbox: boolean;
}) => {
  const currentInputFiles: FileInputType[] = [];
  const { fileContext } = getWorkflowContext();
  const userFiles = await fileContext.prepareFiles({
    files: (fileLinks ?? []).map((url) => ({ url }))
  });
  const concatenateSystemPrompt = [defaultSystemPrompt, systemPrompt]
    .filter(Boolean)
    .join('\n\n-----\n\n');
  const hasLeadingSystemPrompt =
    isInteractiveResume && chatHistories[0]?.obj === ChatRoleEnum.System;
  const historyMessages: ChatItemMiniType[] = [
    ...(hasLeadingSystemPrompt ? [] : getSystemPrompt_ChatItemType(concatenateSystemPrompt)),
    ...chatHistories
  ];

  /**
   * 文件链接会作为 model URL 暴露给 LLM，供 read_files 和其他工具直接使用。
   * 当前轮输入文件额外记录下来，用于 sandbox 场景先上传到隔离目录。
   */
  const workflowSandboxContext = getWorkflowContext().sandboxContext;
  const historyTransformFiles = useSandbox
    ? (files: FileInputType[]) =>
        files.map((file) => ({
          ...file,
          sandboxPath: `${SANDBOX_USER_FILES_PATH}${file.name}`
        }))
    : undefined;
  const currentTransformFiles = useSandbox
    ? (files: FileInputType[]) => {
        const inputFileAllocation = workflowSandboxContext
          ? getSandboxInputFileNameAllocation({
              scopeKey: buildSandboxInputFileScopeKey(workflowSandboxContext),
              contextOwner: workflowSandboxContext
            })
          : undefined;
        return allocateSandboxInputFiles({
          items: files,
          getFilename: (file) => file.name,
          allocation: inputFileAllocation
        }).map(({ item: file, filename }) => ({
          ...file,
          name: filename,
          sandboxPath: `${SANDBOX_USER_FILES_PATH}${filename}`
        }));
      }
    : undefined;
  const messages = await Promise.all(
    historyMessages.map(async (message) => {
      const res = await rewriteWorkflowAIHistoryMessageWithFiles({
        message,
        maxFileAmount: fileContext.limits.maxFileAmount,
        parseHistoryFiles,
        transformFiles: historyTransformFiles
      });
      return res.message;
    })
  );

  // child interactive 的用户输入由子 workflow 消费，不作为父模型的新 user message。
  // 历史中的上一条 AI tool_call 必须保留，provider 依赖它恢复原 call 名称和参数。
  if (!isInteractiveResume) {
    const { message, files } = await rewriteWorkflowAIUserMessageWithFiles({
      message: {
        dataId: responseChatItemId,
        obj: ChatRoleEnum.Human,
        value: runtimePrompt2ChatsValue({
          text: userChatInput,
          files: userFiles
        })
      },
      maxFileAmount: fileContext.limits.maxFileAmount,
      transformFiles: currentTransformFiles
    });
    messages.push(message);
    currentInputFiles.push(...files);
  }

  return {
    messages,
    currentInputFiles
  };
};
