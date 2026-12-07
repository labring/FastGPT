import type { OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import type { FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import React, { useMemo, useState } from 'react';
import { createContext } from 'use-context-selector';
import { getChatSourceKey, type ChatSourceTarget } from '@/web/core/chat/utils';

type WorkflowRuntimeContextType = {
  outLinkAuthData?: OutLinkChatAuthProps;
  /** 标准内部 chat target。ChatBox 终态应优先消费它。 */
  sourceTarget: ChatSourceTarget;
  /** 前端运行时状态隔离 key：`${sourceType}:${sourceId}`。 */
  sourceKey: string;
  chatId: string;
  fileUploadMode: 'runtime' | 'draft';
  /** 分享页等外链场景由服务端下发的应用所属团队文件上传限制。 */
  fileUploadLimits?: FileUploadLimitsType;

  fileUploading: boolean;
  setFileUploadingCount: React.Dispatch<React.SetStateAction<number>>;
};

export const WorkflowRuntimeContext = createContext<WorkflowRuntimeContextType>({
  outLinkAuthData: undefined,
  sourceTarget: {
    sourceType: 'app' as ChatSourceTarget['sourceType'],
    sourceId: ''
  },
  sourceKey: '',
  chatId: '',
  fileUploadMode: 'runtime',
  fileUploadLimits: undefined,
  fileUploading: false,
  setFileUploadingCount: () => {}
});

export const WorkflowRuntimeContextProvider = ({
  sourceTarget,
  chatId,
  outLinkAuthData,
  fileUploadMode,
  fileUploadLimits,
  children
}: {
  sourceTarget: ChatSourceTarget;
  chatId: string;
  outLinkAuthData?: OutLinkChatAuthProps;
  fileUploadMode: WorkflowRuntimeContextType['fileUploadMode'];
  fileUploadLimits?: FileUploadLimitsType;
  children: React.ReactNode;
}) => {
  const [fileUploadingCount, setFileUploadingCount] = useState<number>(0);
  const fileUploading = fileUploadingCount > 0;
  const sourceKey = useMemo(() => getChatSourceKey(sourceTarget), [sourceTarget]);

  const value = useMemoEnhance(
    () => ({
      outLinkAuthData,
      sourceTarget,
      sourceKey,
      chatId,
      fileUploadMode,
      fileUploadLimits,
      fileUploading,
      setFileUploadingCount
    }),
    [
      outLinkAuthData,
      sourceTarget,
      sourceKey,
      chatId,
      fileUploadMode,
      fileUploadLimits,
      fileUploading,
      setFileUploadingCount
    ]
  );

  return (
    <WorkflowRuntimeContext.Provider value={value}>{children}</WorkflowRuntimeContext.Provider>
  );
};
