import { type DispatchNodeResponseType } from '../workflow/runtime/type';
import { FlowNodeTypeEnum } from '../workflow/node/constant';
import { ChatRoleEnum, ChatSourceEnum } from './constants';
import {
  ToolCiteLinksSchema,
  type ChatHistoryItemResType,
  type HistoricalAIChatItemValueItemType,
  type HistoricalChatItemType,
  type ToolCiteLinksType,
  type UserChatItemValueItemType
} from './type';
import { i18nT } from '../../common/i18n/utils';
import { PublishChannelEnum } from '../../support/outLink/constant';
import { removeDatasetCiteText } from '../ai/llm/utils';
import { childrenResponseFields, getChildrenResponses } from './utils/mergeNode';
import { getUserChatSelect } from './input/utils';

/**
 * 合并两段历史，并把 system 消息排到最前。
 *
 * 比较函数必须同时看 a、b：只看 a 时两条 system 消息互相都「更小」，排序结果依赖引擎实现，
 * 多条 system 会被倒序。按「是否 system」比较后依赖 sort 的稳定性，各组内部保持原顺序。
 */
export const concatHistories = <
  T1 extends HistoricalChatItemType,
  T2 extends HistoricalChatItemType = T1
>(
  histories1: readonly T1[],
  histories2: readonly T2[]
): (T1 | T2)[] => {
  const newHistories: (T1 | T2)[] = [...histories1, ...histories2];
  const rolePriority = (item: HistoricalChatItemType) => (item.obj === ChatRoleEnum.System ? 0 : 1);
  return newHistories.sort((a, b) => rolePriority(a) - rolePriority(b));
};

export const hasContextCheckpoint = (history: HistoricalChatItemType) =>
  history.obj === ChatRoleEnum.AI &&
  history.value.some((value) => !value.displayOnly && Boolean(value.contextCheckpoint));

/**
 * 判定当前节点响应是否属于供模型消费的工具执行详情。
 *
 * 模型发起的工具调用结果（无论成功或业务报错）会作为工具输出提交给上层大模型继续推理，
 * 且已在消息内部的工具折叠卡片中展示，不应被提升为整轮对话或工作流的顶层失败错误。
 *
 * 新响应优先使用执行器记录的 isToolCall，区分画布直接执行和模型工具调用。
 * 历史响应缺少该字段时沿用以下判定依据：
 * 1. 显式工具节点类型（FlowNodeTypeEnum.tool / toolSet）；
 * 2. 具备 Function Calling 调用与消费特征：
 *    - 绑定了 Agent 调度的 toolId；
 *    - 或产生并挂载了供大模型继续推理消费的 toolRes（子应用工具、自定义工具、系统工具在被调用时均会生成 toolRes）。
 */
export const isToolExecutionResponse = (item: ChatHistoryItemResType): boolean => {
  if (item.isToolCall !== undefined) return item.isToolCall;

  if (item.moduleType === FlowNodeTypeEnum.tool || item.moduleType === FlowNodeTypeEnum.toolSet) {
    return true;
  }

  if (item.toolRes !== undefined || Boolean(item.toolId)) {
    return true;
  }

  return false;
};

/**
 * 从节点响应列表中定位导致会话、Agent 或工作流失败的目标错误节点。
 *
 * 前后端在处理顶层失败错误时统一遵循该逻辑：
 * 1. 忽略被错误捕获分支（catchError）正常捕获的节点（errorCaptured === true）；
 * 2. 忽略工具执行节点（isToolExecutionResponse === true），因为工具报错会由大模型继续推理消化；
 * 3. 优先取顶层根节点错误（!item.parentId），保持容器封装与层级边界；
 * 4. 若无根节点错误，但存在未正常挂载到父级的错误节点（例如容器执行异常中断导致孤儿节点），
 *    允许从后往前提取作为兜底，避免流程崩溃时静默吞错。
 */
export const findFailedResponseNode = (
  responseData: ChatHistoryItemResType[] = []
): ChatHistoryItemResType | undefined => {
  const isCandidate = (item: ChatHistoryItemResType) =>
    !item.errorCaptured && !isToolExecutionResponse(item) && Boolean(item.error || item.errorText);

  // 1. 优先匹配根节点（!item.parentId）
  const rootErrorNode = responseData.findLast((item) => !item.parentId && isCandidate(item));
  if (rootErrorNode) return rootErrorNode;

  // 2. 孤儿节点兜底：仅当节点的父级未被记录（如父容器崩溃未生成自身 nodeResponse）时，才作为未挂载异常兜底暴露
  const nodeIds = new Set(responseData.map((item) => item.id).filter(Boolean));
  return responseData.findLast(
    (item) => isCandidate(item) && Boolean(item.parentId && !nodeIds.has(item.parentId))
  );
};

const publicNodeMap: Record<string, boolean> = {
  [FlowNodeTypeEnum.appModule]: true,
  [FlowNodeTypeEnum.pluginModule]: true,
  [FlowNodeTypeEnum.datasetSearchNode]: true,
  [FlowNodeTypeEnum.agent]: true,
  [FlowNodeTypeEnum.pluginOutput]: true,
  [FlowNodeTypeEnum.runApp]: true,
  [FlowNodeTypeEnum.toolCall]: true,
  [FlowNodeTypeEnum.tool]: true
};

const publicNodeResponseFields: Record<string, boolean> = {
  pluginOutput: true,
  runningTime: true,
  toolId: true
};

const treeNodeResponseFields: Record<string, boolean> = {
  ...publicNodeResponseFields,
  parentId: true,
  moduleNameArgs: true,
  totalPoints: true,
  childResponseCount: true,
  isToolCall: true,
  errorCaptured: true,
  errorText: true
};

const getNodeResponseFieldMap = ({
  responseDetail,
  keepTreeFields
}: {
  responseDetail: boolean;
  keepTreeFields: boolean;
}) => {
  const fields = keepTreeFields ? treeNodeResponseFields : publicNodeResponseFields;

  return responseDetail
    ? {
        quoteList: true,
        retrievalResults: true,
        ...fields
      }
    : fields;
};

const filterNodeResponseData = ({
  nodeResponses = [],
  responseDetail = false,
  keepTreeFields = false,
  isOutLink = false
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  keepTreeFields?: boolean;
  isOutLink?: boolean;
}) => {
  const fieldMap = getNodeResponseFieldMap({ responseDetail, keepTreeFields });

  return nodeResponses
    .filter((item) => publicNodeMap[item.moduleType])
    .map((item) => {
      const obj: DispatchNodeResponseType = {};
      for (const key in item) {
        const childField = key as (typeof childrenResponseFields)[number];
        if (childrenResponseFields.includes(childField)) {
          const childResponses = item[childField] as ChatHistoryItemResType[] | undefined;
          obj[childField] = filterNodeResponseData({
            nodeResponses: childResponses,
            responseDetail,
            keepTreeFields,
            isOutLink
          });
        } else if (fieldMap[key]) {
          (obj as Record<string, unknown>)[key] = item[key as keyof ChatHistoryItemResType];
        }
      }

      if (isOutLink && (item.errorText || item.error)) {
        obj.errorText = PUBLIC_OUTLINK_ERROR_TEXT;
      }

      if (keepTreeFields) {
        return {
          id: item.id,
          nodeId: item.nodeId,
          moduleName: item.moduleName,
          moduleType: item.moduleType,
          ...obj
        } as ChatHistoryItemResType;
      }

      return {
        moduleType: item.moduleType,
        ...obj
      } as ChatHistoryItemResType;
    });
};

export const PUBLIC_OUTLINK_ERROR_TEXT = i18nT('common:core.chat.error.Chat error');

const outLinkPluginSafeKeys: ReadonlyArray<keyof ChatHistoryItemResType> = [
  'pluginOutput',
  'runningTime',
  'toolId',
  'parentId',
  'moduleLogo',
  'moduleNameArgs',
  'totalPoints',
  'childResponseCount',
  'isToolCall',
  'errorCaptured',
  'textOutput',
  'reasoningText',
  'model',
  'tokens',
  'inputTokens',
  'outputTokens',
  'cqResult',
  'ifElseResult',
  'extractResult',
  'userSelectResult',
  'formInputResult',
  'agentPlanStatus',
  'agentPlanResult',
  'loopResult',
  'parallelResult',
  'mergeSignId'
];

const copyResponseField = <K extends keyof ChatHistoryItemResType>({
  target,
  source,
  key
}: {
  target: ChatHistoryItemResType;
  source: ChatHistoryItemResType;
  key: K;
}) => {
  if (source[key] !== undefined) target[key] = source[key];
};

/** 复用 `ToolCiteLinksSchema` 逐项校验并提取合法 `{ name, url }` 引用链接列表。 */
export const extractValidToolCiteLinks = (value: unknown): ToolCiteLinksType[] | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const rawLinks = 'citeLinks' in value ? value.citeLinks : undefined;
  if (!Array.isArray(rawLinks) || rawLinks.length === 0) return undefined;
  const citeLinks = rawLinks.flatMap((entry) => {
    const parsed = ToolCiteLinksSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return citeLinks.length > 0 ? citeLinks : undefined;
};

const extractSafeToolCiteRes = (value: unknown): { citeLinks: ToolCiteLinksType[] } | undefined => {
  const citeLinks = extractValidToolCiteLinks(value);
  return citeLinks ? { citeLinks } : undefined;
};

/**
 * 过滤外链插件（workflowTool）的节点响应详情：保留节点身份、树结构与 `pluginOutput`，
 * 按 `responseDetail` 门控引用与安全 `citeLinks`，剔除 `httpResult`/`codeLog`/`headers`/`params`/`body`/`systemPrompt`/原始 `toolRes` 等排障字段。
 */
export const filterOutLinkPluginNodeResponseData = ({
  nodeResponses = [],
  responseDetail = false
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
}): ChatHistoryItemResType[] => {
  const allowedKeys: ReadonlyArray<keyof ChatHistoryItemResType> = responseDetail
    ? [...outLinkPluginSafeKeys, 'quoteList', 'retrievalResults']
    : outLinkPluginSafeKeys;

  return nodeResponses.map((item) => {
    const filtered: ChatHistoryItemResType = {
      id: item.id,
      nodeId: item.nodeId,
      moduleName: item.moduleName,
      moduleType: item.moduleType
    };
    for (const key of allowedKeys) copyResponseField({ target: filtered, source: item, key });
    for (const childField of childrenResponseFields) {
      const children = item[childField];
      if (Array.isArray(children)) {
        filtered[childField] = filterOutLinkPluginNodeResponseData({
          nodeResponses: children,
          responseDetail
        });
      }
    }
    if (!responseDetail) {
      if (item.moduleType === FlowNodeTypeEnum.datasetSearchNode) {
        delete filtered.textOutput;
      }
      if (typeof filtered.textOutput === 'string') {
        filtered.textOutput = removeAIResponseCite(filtered.textOutput, false);
      }
      if (typeof filtered.reasoningText === 'string') {
        filtered.reasoningText = removeAIResponseCite(filtered.reasoningText, false);
      }
    }
    if (item.errorText || item.error) filtered.errorText = PUBLIC_OUTLINK_ERROR_TEXT;
    if (responseDetail) {
      const safeToolRes = extractSafeToolCiteRes(item.toolRes);
      if (safeToolRes) filtered.toolRes = safeToolRes;
    }
    return filtered;
  });
};

/**
 * 过滤工作流节点对外可见的响应字段。
 *
 * 公共 API 和分享场景不应直接暴露完整 nodeResponse，只保留旧契约中的展示字段。
 * childrenResponses 与历史 detail 字段会递归过滤，保证新旧数据结构返回口径一致。
 */
export const filterPublicNodeResponseData = ({
  nodeRespones = [],
  responseDetail = false
}: {
  nodeRespones?: ChatHistoryItemResType[];
  responseDetail?: boolean;
}) =>
  filterNodeResponseData({
    nodeResponses: nodeRespones,
    responseDetail
  });

/**
 * 过滤前端树形详情需要的 nodeResponse 字段。
 *
 * 与 public/share 过滤不同，SSE 和 completion response 需要保留 `id/parentId` 等树形归属
 * 字段，否则乱序 child 无法在前端挂回 parent；但仍过滤 toolInput/toolRes 等大字段或敏感字段。
 */
export const filterNodeResponseTreeData = ({
  nodeResponses = [],
  responseDetail = false,
  isOutLink = false
}: {
  nodeResponses?: ChatHistoryItemResType[];
  responseDetail?: boolean;
  isOutLink?: boolean;
}) =>
  filterNodeResponseData({
    nodeResponses,
    responseDetail,
    keepTreeFields: true,
    isOutLink
  });

/**
 * 递归剔除节点响应中的内容审核详情记录（moderationRecords）。
 *
 * 用于无应用写权限（仅读权限或公开分享）的场景，避免向非写权限成员暴露审核命中标签、分数、敏感词及被审原文。
 */
export const stripModerationRecordsFromNodeResponses = (
  nodeResponses: ChatHistoryItemResType[] = []
): ChatHistoryItemResType[] => {
  return nodeResponses.map((item) => {
    const { moderationRecords: _removed, ...rest } = item;
    const nextItem: ChatHistoryItemResType = { ...rest };

    for (const childField of childrenResponseFields) {
      const childList = nextItem[childField] as ChatHistoryItemResType[] | undefined;
      if (Array.isArray(childList)) {
        nextItem[childField] = stripModerationRecordsFromNodeResponses(childList);
      }
    }

    return nextItem;
  });
};

// Remove dataset cite in ai response
export const removeAIResponseCite = <T extends HistoricalAIChatItemValueItemType[] | string>(
  value: T,
  retainCite: boolean
): T => {
  if (retainCite) return value;

  if (typeof value === 'string') {
    return removeDatasetCiteText(value, false) as T;
  }

  return value.map<HistoricalAIChatItemValueItemType>((item) => ({
    ...item,
    ...(item.text?.content
      ? {
          text: {
            ...item.text,
            content: removeDatasetCiteText(item.text.content, false)
          }
        }
      : {}),
    ...(item.reasoning?.content
      ? {
          reasoning: {
            ...item.reasoning,
            content: removeDatasetCiteText(item.reasoning.content, false)
          }
        }
      : {})
  })) as T;
};

export const removeEmptyUserInput = (input?: UserChatItemValueItemType[]) => {
  return (
    input?.filter((item) => {
      // 全部跳过也是一次有效的结构化提交。
      if (getUserChatSelect([item])) return true;
      // 有文本内容，保留
      if (item.text?.content?.trim()) {
        return true;
      }
      // 有文件且文件有 key 或 url，保留
      if (item.file && (item.file.key || item.file.url)) {
        return true;
      }
      // 其他情况过滤掉
      return false;
    }) || []
  );
};

export const getPluginOutputsFromChatResponses = (responses: ChatHistoryItemResType[]) => {
  const outputs =
    responses.find((item) => item.moduleType === FlowNodeTypeEnum.pluginOutput)?.pluginOutput ?? {};
  return outputs;
};

/** 将发布渠道映射为聊天来源，企微 Webhook 与长连接共用现有企微统计来源。 */
export const getChatSourceByPublishChannel = (publishChannel: PublishChannelEnum) => {
  switch (publishChannel) {
    case PublishChannelEnum.share:
      return ChatSourceEnum.share;
    case PublishChannelEnum.iframe:
      return ChatSourceEnum.share;
    case PublishChannelEnum.apikey:
      return ChatSourceEnum.api;
    case PublishChannelEnum.mcp:
      return ChatSourceEnum.mcpPublish;
    case PublishChannelEnum.dingtalk:
      return ChatSourceEnum.dingtalk;
    case PublishChannelEnum.feishu:
      return ChatSourceEnum.feishu;
    case PublishChannelEnum.wecom:
    case PublishChannelEnum.wecomWebsocket:
      return ChatSourceEnum.wecom;
    case PublishChannelEnum.wechat:
      return ChatSourceEnum.wechat;
    case PublishChannelEnum.officialAccount:
      return ChatSourceEnum.official_account;
    default:
      return ChatSourceEnum.online;
  }
};

/**
 * 扁平化节点响应树。
 *
 * 新数据使用 childrenResponses，历史数据可能仍在 pluginDetail/toolDetail 等字段中；
 * 统一通过 getChildrenResponses 递归展开，供统计、标签计算和详情搜索复用。
 */
export const getFlatAppResponses = (res: ChatHistoryItemResType[]): ChatHistoryItemResType[] => {
  return res
    .map((item) => {
      return [item, ...getFlatAppResponses(getChildrenResponses(item))];
    })
    .flat();
};

/**
 * 提取一组用户消息值里的纯文本（file/select 等非文本项忽略），多段以换行拼接。
 *
 * 场景：同义词映射装饰需要「用户原始问题」——Agent 生成的检索词往往已被 LLM
 * 改写成标准词（例：问题「枕瓜排骨汤」→ 检索词「冬瓜排骨汤的做法」），别名只
 * 存在于用户原始输入里；工作流 dispatch、agent 工具 provider、agentic 路由
 * 三处共用本函数，避免各写一份提取逻辑在结构变化时互相漂移。
 */
export const getChatItemTextContent = (values?: UserChatItemValueItemType[]): string => {
  return (values ?? [])
    .map((item) => ('text' in item && item.text?.content ? item.text.content : ''))
    .filter(Boolean)
    .join('\n');
};
