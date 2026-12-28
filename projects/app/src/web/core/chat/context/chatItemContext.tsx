import type {
  ChatBoxInputFormType,
  ComponentRef as ChatComponentRef
} from '@/components/core/chat/ChatContainer/ChatBox/type';
import { PluginRunBoxTabEnum } from '@/components/core/chat/ChatContainer/PluginRunBox/constants';
import React, { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { createContext } from 'use-context-selector';
import { useForm, type UseFormReturn } from 'react-hook-form';
import { defaultChatData } from '@/global/core/chat/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppChatConfigType, AppTypeRead } from '@fastgpt/global/core/app/type';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { type FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { type SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import type { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import type { ResolvedChatAuthTargetInput } from '@/web/core/chat/type';
import type { WorkflowBuilderVersion } from '@fastgpt/global/core/workflow/builder/type';

export type WorkflowBuilderVersionActions = {
  /** 所有版本卡与画布横幅共享的应用状态。 */
  isApplying: boolean;
  applyVersion: (
    version: WorkflowBuilderVersion,
    responseChatItemId: string
  ) => Promise<WorkflowBuilderVersion>;
  notifyVersionExpired: () => void;
};

type ChatAgentBuilderVersionActions = {
  isApplying: boolean;
  applyConfig: (responseChatItemId: string) => void;
};

type ContextProps = {
  showRouteToDatasetDetail: boolean;
  canDownloadSource: boolean;
  isShowCite: boolean;
  isShowFullText: boolean;
  showRunningStatus: boolean;
  showSkillReferences: boolean;
  showWholeResponse: boolean;
  showPoints?: boolean;
  showAvatar?: boolean;
  showSandboxAction?: boolean;
};
type ChatBoxDataType = {
  chatId?: string;
  /**
   * 前端 ChatBox 内部状态隔离 key，格式为 `${sourceType}:${sourceId}`。
   * `appId` 字段仍保留为历史 UI 和 App-only 展示兼容字段，不再作为标准状态隔离依据。
   */
  sourceKey?: string;
  appId: string;
  title?: string;
  userAvatar?: string;
  /** 与 init 接口对齐；侧栏轮询、ChatBox `enableAutoResume` 依赖其是否为 generating */
  chatGenerateStatus?: ChatGenerateStatusEnum;
  hasBeenRead?: boolean;

  app: {
    chatConfig?: AppChatConfigType;
    name: string;
    avatar?: string;
    intro?: string;
    canUse?: boolean;
    type: AppTypeRead;
    pluginInputs: FlowNodeInputItemType[];
    chatModels?: string[];
    useAgentSandbox?: boolean;
  };
};

// 知识库引用相关 type
export type GetQuoteDataBasicProps = ResolvedChatAuthTargetInput & {
  chatId: string;
  chatItemDataId: string;
};
export type GetCollectionQuoteDataProps = GetQuoteDataBasicProps & {
  quoteId?: string;
  collectionId: string;
  sourceId: string;
  sourceName: string;
  datasetId: string;
};
export type GetExternalQuoteSourceDataProps = GetQuoteDataBasicProps & {
  quoteId?: string;
  collectionId: string;
  datasetId: string;
  remoteDocumentId: string;
  sourceName: string;
  sourceUrl?: string;
  canDownloadExternalSource?: boolean;
};
export type GetAllQuoteDataProps = GetQuoteDataBasicProps & {
  collectionIdList: string[];
  sourceId?: string;
  sourceName?: string;
};
export type GetQuoteProps =
  | GetAllQuoteDataProps
  | GetCollectionQuoteDataProps
  | GetExternalQuoteSourceDataProps;
export type QuoteDataType = {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetQuoteProps;
  singleQuote?: boolean;
};
export type OnOpenCiteModalProps = {
  collectionId?: string;
  sourceId?: string;
  sourceName?: string;
  datasetId?: string;
  quoteId?: string;
  singleQuote?: boolean;
  isExternalDataset?: boolean;
  remoteDocumentId?: string;
  canReadExternalSource?: boolean;
  canDownloadExternalSource?: boolean;
};

type ChatItemContextType = {
  ChatBoxRef: React.RefObject<ChatComponentRef> | null;
  variablesForm: UseFormReturn<ChatBoxInputFormType, any>;
  pluginRunTab: PluginRunBoxTabEnum;
  setPluginRunTab: React.Dispatch<React.SetStateAction<PluginRunBoxTabEnum>>;
  resetVariables: (props?: {
    variables: Record<string, any> | undefined;
    variableList?: VariableItemType[];
  }) => void;
  clearChatRecords: () => void;
  chatBoxData: ChatBoxDataType;
  setChatBoxData: React.Dispatch<React.SetStateAction<ChatBoxDataType>>;
  isPlugin: boolean;

  datasetCiteData?: QuoteDataType;
  setCiteModalData: React.Dispatch<React.SetStateAction<QuoteDataType | undefined>>;
  isVariableVisible: boolean;
  setIsVariableVisible: React.Dispatch<React.SetStateAction<boolean>>;
  resetUIState: () => void;
  workflowBuilderVersionActions?: WorkflowBuilderVersionActions;
  chatAgentBuilderVersionActions?: ChatAgentBuilderVersionActions;
} & ContextProps;

export const ChatItemContext = createContext<ChatItemContextType>({
  showRouteToDatasetDetail: true,
  canDownloadSource: true,
  isShowCite: true,
  isShowFullText: true,
  showRunningStatus: true,
  showSkillReferences: true,
  showWholeResponse: true,
  showPoints: false,
  showSandboxAction: true,
  ChatBoxRef: null,
  // @ts-expect-error -- createContext 默认占位值，运行时由 Provider 注入真实表单实例
  variablesForm: undefined,
  pluginRunTab: PluginRunBoxTabEnum.input,
  setPluginRunTab: function (_value: React.SetStateAction<PluginRunBoxTabEnum>): void {
    throw new Error('Function not implemented.');
  },
  resetVariables: function (_props?: {
    variables: Record<string, any> | undefined;
    variableList?: VariableItemType[];
  }): void {
    throw new Error('Function not implemented.');
  },
  clearChatRecords: function (): void {
    throw new Error('Function not implemented.');
  },

  datasetCiteData: undefined,
  setCiteModalData: function (_value: React.SetStateAction<QuoteDataType | undefined>): void {
    throw new Error('Function not implemented.');
  },
  isVariableVisible: true,
  setIsVariableVisible: function (_value: React.SetStateAction<boolean>): void {
    throw new Error('Function not implemented.');
  },
  resetUIState: function (): void {
    throw new Error('Function not implemented.');
  },
  workflowBuilderVersionActions: undefined
});

/*
    Chat 对象的上下文
*/
const ChatItemContextProvider = ({
  children,
  showRouteToDatasetDetail,
  canDownloadSource,
  isShowCite,
  isShowFullText,
  showRunningStatus,
  showSkillReferences,
  showWholeResponse,
  showPoints = false,
  showAvatar = true,
  showSandboxAction = true,
  workflowBuilderVersionActions,
  chatAgentBuilderVersionActions
}: {
  children: ReactNode;
  workflowBuilderVersionActions?: WorkflowBuilderVersionActions;
  chatAgentBuilderVersionActions?: ChatAgentBuilderVersionActions;
} & ContextProps) => {
  const ChatBoxRef = useRef<ChatComponentRef>(null);
  const variablesForm = useForm<ChatBoxInputFormType>();
  const [isVariableVisible, setIsVariableVisible] = useState(true);

  const [chatBoxData, setChatBoxData] = useState<ChatBoxDataType>({
    ...defaultChatData
  });

  const isPlugin = chatBoxData.app.type === AppTypeEnum.workflowTool;

  // plugin
  const [pluginRunTab, setPluginRunTab] = useState<PluginRunBoxTabEnum>(PluginRunBoxTabEnum.input);

  const resetVariables = useCallback(
    (props?: { variables?: Record<string, any>; variableList?: VariableItemType[] }) => {
      const { variables = {}, variableList = [] } = props || {};

      const values = variablesForm.getValues();

      if (variableList.length) {
        const varValues: Record<string, any> = {};
        variableList.forEach((item) => {
          varValues[item.key] = variables[item.key] ?? variables[item.label] ?? item.defaultValue;
        });

        variablesForm.reset({
          ...values,
          variables: varValues
        });
      } else {
        variablesForm.reset({
          ...values,
          variables
        });
      }
    },
    [variablesForm]
  );

  const [datasetCiteData, setCiteModalData] = useState<QuoteDataType>();

  const resetUIState = useCallback(() => {
    setCiteModalData(undefined);
    setIsVariableVisible(true);
    setPluginRunTab(PluginRunBoxTabEnum.input);
  }, []);

  const clearChatRecords = useCallback(() => {
    const variables = chatBoxData?.app?.chatConfig?.variables || [];
    const values = variablesForm.getValues();
    const nextVariables: Record<string, any> = {};

    variables.forEach((item) => {
      nextVariables[item.key] = item.defaultValue ?? '';
    });
    variablesForm.reset({
      ...values,
      variables: nextVariables,
      chatStarted: false
    });

    resetUIState();
    ChatBoxRef.current?.restartChat?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- variablesForm 引用稳定，仅在变量配置变化时重建回调
  }, [chatBoxData?.app?.chatConfig?.variables, resetUIState]);

  const contextValue = useMemo(() => {
    return {
      chatBoxData,
      setChatBoxData,
      isPlugin,
      ChatBoxRef,
      variablesForm,
      pluginRunTab,
      setPluginRunTab,
      resetVariables,
      clearChatRecords,
      showRouteToDatasetDetail,
      canDownloadSource,
      isShowCite,
      isShowFullText,
      showRunningStatus,
      showSkillReferences,
      showWholeResponse,
      showPoints,
      showAvatar,
      showSandboxAction,

      datasetCiteData,
      setCiteModalData,
      isVariableVisible,
      setIsVariableVisible,
      resetUIState,
      workflowBuilderVersionActions,
      chatAgentBuilderVersionActions
    };
  }, [
    chatBoxData,
    isPlugin,
    variablesForm,
    pluginRunTab,
    resetVariables,
    clearChatRecords,
    showRouteToDatasetDetail,
    canDownloadSource,
    isShowCite,
    showRunningStatus,
    showSkillReferences,
    isShowFullText,
    showWholeResponse,
    showPoints,
    showAvatar,
    showSandboxAction,
    datasetCiteData,
    setCiteModalData,
    isVariableVisible,
    setIsVariableVisible,
    resetUIState,
    workflowBuilderVersionActions,
    chatAgentBuilderVersionActions
  ]);

  return <ChatItemContext.Provider value={contextValue}>{children}</ChatItemContext.Provider>;
};

export default ChatItemContextProvider;
