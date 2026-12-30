import { getSystemTime } from '@fastgpt/global/common/time/timezone';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { chatValue2RuntimePrompt, runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { getAgentLoopHistories } from '../../../utils';
import { filterDatasetsByTmbId } from '../../../../../dataset/utils';
import { canUseMemberAcl } from '../../../../../../support/permission/utils';
import { hasWorkflowResource } from '../../../context/resource';
import { getWorkflowResourceContext } from '../../../context';
import type { DeployedSkillInfo } from '../../../../../ai/sandbox/application/runtime/skill/types';
import {
  buildWorkflowAICurrentInputFiles,
  rewriteWorkflowAIHistoryMessageWithFiles,
  rewriteWorkflowAIUserMessageWithFiles
} from '../../fileContext';
import {
  type AgentLoopCoreInputFile,
  type AgentLoopCoreSelectedDatasetContext,
  type AgentLoopCoreSelectedDatasetInput
} from '../../agentLoopCore/interface';

export type AgentInputFile = AgentLoopCoreInputFile;

type AgentSelectedDatasetInput = AgentLoopCoreSelectedDatasetInput;

type AgentSelectedDatasetContext = AgentLoopCoreSelectedDatasetContext;

/**
 * 加载知识库
 */
export const loadAgentDatasetContext = async ({
  selectedDataset = [],
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor,
  authTmbId = false
}: {
  selectedDataset?: AgentSelectedDatasetInput[];
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  authTmbId?: boolean;
}): Promise<AgentSelectedDatasetContext[]> => {
  if (selectedDataset.length === 0) return [];

  const uniqueSelectedDatasets: Array<{
    item: AgentSelectedDatasetInput;
    datasetId: string;
  }> = [];
  const seenDatasetIds = new Set<string>();
  for (const item of selectedDataset) {
    const normalizedId = normalizeEntityId(String(item.datasetId));
    if (seenDatasetIds.has(normalizedId)) continue;
    seenDatasetIds.add(normalizedId);
    uniqueSelectedDatasets.push({ item, datasetId: normalizedId });
  }

  const datasetIds = uniqueSelectedDatasets.map((entry) => entry.datasetId);
  const resourceContext = getWorkflowResourceContext();
  const uncheckedDatasetIds = datasetIds.filter(
    (id) => !hasWorkflowResource({ context: resourceContext, type: 'dataset', id })
  );
  const allowMemberAcl = canUseMemberAcl({
    tmbId,
    hasVerifiedMember,
    isAnonymousVisitor
  });
  let authorizedDatasetIds = datasetIds;
  if (authTmbId) {
    if (!allowMemberAcl) return [];
    authorizedDatasetIds = (
      await filterDatasetsByTmbId({
        datasetIds,
        tmbId
      })
    ).map((id) => normalizeEntityId(String(id)));
  } else if (uncheckedDatasetIds.length > 0) {
    if (!allowMemberAcl) {
      authorizedDatasetIds = datasetIds.filter((id) => !uncheckedDatasetIds.includes(id));
    } else {
      const allowedUncheckedSet = new Set(
        (
          await filterDatasetsByTmbId({
            datasetIds: uncheckedDatasetIds,
            tmbId
          })
        ).map((id) => normalizeEntityId(String(id)))
      );
      authorizedDatasetIds = datasetIds.filter(
        (id) => !uncheckedDatasetIds.includes(id) || allowedUncheckedSet.has(id)
      );
    }
  }
  if (authorizedDatasetIds.length === 0) return [];
  const authorizedDatasetIdSet = new Set(authorizedDatasetIds);

  const datasets = await injectRepo(DatasetRepoToken).listSummariesByIds({
    ids: authorizedDatasetIds,
    ...(resourceContext &&
    uncheckedDatasetIds.length === 0 &&
    resourceContext.teamId &&
    !resourceContext.isRoot
      ? { teamId: normalizeEntityId(String(resourceContext.teamId)) }
      : {})
  });
  const datasetMap = new Map(
    datasets.map((item) => [
      normalizeEntityId(String(item._id)),
      {
        name: item.name || '',
        intro: item.intro || ''
      }
    ])
  );

  return uniqueSelectedDatasets
    .filter(({ datasetId }) => authorizedDatasetIdSet.has(datasetId))
    .map(({ item, datasetId }) => {
      const dataset = datasetMap.get(datasetId);

      return {
        ...item,
        datasetId,
        // 选中态只作为资源引用来源；模型可见的知识库名称和介绍在运行时重新读取。
        name: dataset?.name || item.name || datasetId,
        intro: dataset?.intro
      };
    });
};

export type UseUserContextResult = {
  chatHistories: ChatItemMiniType[];
  currentFiles: AgentInputFile[];
  queryInput: string;
  getCurrentMessages: (params?: {
    skillInfos?: DeployedSkillInfo[];
    currentWorkingDirectory?: string;
  }) => Promise<{
    rewrittenHistories: ChatItemMiniType[];
    currentUserMessage: ChatItemMiniType;
  }>;
};

const MAX_AGENT_HISTORIES = 50;

/**
 * 准备 Agent 本轮 user context。
 *
 * 第一阶段先解析历史文件、本轮输入文件和知识库上下文；
 * sandbox/skill 初始化依赖 currentFiles。等 sandbox 返回 cwd、skill 返回 SKILL.md
 * 元信息后，再通过 getCurrentMessages 生成最终模型 messages。
 */
export const useUserContext = async ({
  history = MAX_AGENT_HISTORIES,
  histories,
  currentFiles = [],
  currentUserInput,
  currentQuery,
  currentDataId,
  maxFileAmount,
  parseHistoryFiles = false,
  selectedDataset,
  authTmbId,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor,
  timezone
}: {
  history?: ChatItemMiniType[] | number;
  histories?: ChatItemMiniType[];
  currentFiles?: string[];
  currentUserInput: string;
  currentQuery?: ChatItemMiniType['value'];
  currentDataId?: string;
  maxFileAmount: number;
  parseHistoryFiles?: boolean;
  selectedDataset?: AgentSelectedDatasetInput[];
  authTmbId?: boolean;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  timezone: string;
}): Promise<UseUserContextResult> => {
  const chatHistories = getAgentLoopHistories(history, histories);

  const rewrittenHistories = await Promise.all(
    chatHistories.map(async (message) => {
      const res = await rewriteWorkflowAIHistoryMessageWithFiles({
        message,
        maxFileAmount,
        parseHistoryFiles
      });
      return res.message;
    })
  );

  // 获取本轮的文件输入
  const { text: queryInput = '', files: queryFiles = [] } = currentQuery
    ? chatValue2RuntimePrompt(currentQuery)
    : { text: '', files: [] };
  const currentMessage: ChatItemMiniType = {
    dataId: currentDataId,
    obj: ChatRoleEnum.Human,
    value: runtimePrompt2ChatsValue({
      text: currentUserInput,
      files: queryFiles
    })
  };
  const currentInputFiles = await buildWorkflowAICurrentInputFiles({
    currentFiles,
    currentQuery,
    maxFileAmount
  });

  // 获取知识库
  const selectedDatasetWithIntro = await loadAgentDatasetContext({
    selectedDataset,
    tmbId,
    hasVerifiedMember,
    isAnonymousVisitor,
    authTmbId
  });

  return {
    chatHistories,
    currentFiles: currentInputFiles,
    queryInput,
    getCurrentMessages: async ({ skillInfos, currentWorkingDirectory } = {}) => {
      // 当前 Human 才注入 sandbox、skill、知识库和当前时间，历史只保留稳定文件上下文。
      const { message: currentUserMessage } = await rewriteWorkflowAIUserMessageWithFiles({
        message: currentMessage,
        maxFileAmount,
        files: currentInputFiles,
        query: currentUserInput,
        reminderContext: {
          skillInfos,
          selectedDataset: selectedDatasetWithIntro,
          currentWorkingDirectory,
          currentTime: getSystemTime(timezone)
        }
      });

      return {
        rewrittenHistories,
        currentUserMessage
      };
    }
  };
};
