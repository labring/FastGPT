import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import type {
  ChatSubagentItemRepository,
  ChatSubagentRunRead
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import {
  createEntityId,
  EntityIdStringSchema,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import {
  ChatRoleEnum,
  type ChatSourceTypeEnum,
  type SubAgentRunStatus
} from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { hydrateSubagentRuns } from '../../../../../../chat/offload';

/** Tool 模式 chatAgent 对外暴露的可选续跑入参名。 */
export const RESUME_AGENT_ID_PARAM_KEY = 'resumeAgentId';

/** 子 Agent 持久化归属的根会话轮次作用域。 */
export type SubAgentRootScope = Readonly<{
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  responseChatItemId: string;
}>;

/** 子 Agent 系统提示词契约：明确禁用直接提问、仅返回终态回复，避免中间旁白丢失关键结论。 */
export const SUB_AGENT_SYSTEM_PROMPT_EXTENSION = `<subagent_execution_contract>
You are running as a delegated sub-agent tool invoked by a parent agent.
1. You cannot directly interact with the end user. If critical information, clarification, or user approval is missing, clearly list the exact questions and options in your final reply so the parent agent can answer or ask the user and resume you.
2. Only your final assistant message (with no pending tool calls) is returned to the parent agent; intermediate narration during tool calls is not returned. Ensure your final reply is self-contained with complete findings, conclusions, and any created file paths or artifacts.
</subagent_execution_contract>`;

/**
 * 确定性提取子 Agent 本次运行的纯净最终文本：
 * - 正常完成：优先取最后一个无 `tools` 的非空 assistant 分组；兜底取最后一个非空 `text.content` 分组；
 * - 失败/停止：取最后一个非空 `text.content` 分组。
 */
export const extractSubAgentFinalAnswer = (
  runItems: readonly AIChatItemValueItemType[],
  status: SubAgentRunStatus
): string => {
  const visible = runItems.filter((item) => !item.displayOnly);
  const finalNoTool =
    status === 'completed'
      ? visible.findLast((item) => item.text?.content?.trim() && !item.tools?.length)
      : undefined;
  return (
    (finalNoTool ?? visible.findLast((item) => item.text?.content?.trim()))?.text?.content ?? ''
  );
};

type ResolveSubAgentSessionResult =
  | {
      ok: true;
      subSessionId: string;
      runSeq: number;
      parentRunSeq?: number;
      histories: ChatItemMiniType[];
    }
  | { ok: false; errorMessage: string };

const fail = (errorMessage: string): ResolveSubAgentSessionResult => ({ ok: false, errorMessage });

/**
 * Option A：以 chatitems.deleteTime === null 为唯一事实源校验有效因果链（当前在途父轮次视为存活）：
 * - 仅真实分叉持久化 `parentRunSeq`，线性续跑缺省按 `runSeq - 1` 推导；回退删除中间轮次后在有效前缀分叉续跑的新分支
 *   可凭 `parentRunSeq` 跳过已删旧分支并连续恢复；原线性分支下游（含缺口/损坏跳过）因前驱失效仍被严格截断。
 */
const filterValidCausalRuns = async ({
  scope,
  runs,
  targetParentRunSeq
}: {
  scope: SubAgentRootScope;
  runs: readonly ChatSubagentRunRead[];
  targetParentRunSeq?: number;
}): Promise<ChatSubagentRunRead[]> => {
  const uniqueRoundIds = Array.from(new Set(runs.map((run) => run.rootChatItemDataId)));
  const pastRoundIds = uniqueRoundIds.filter((id) => id !== scope.responseChatItemId);
  const liveRoundIds = new Set<string>(
    uniqueRoundIds.includes(scope.responseChatItemId) ? [scope.responseChatItemId] : []
  );
  if (pastRoundIds.length > 0) {
    const docs = await injectRepo(ChatItemRepoToken).listByDataIds({
      sourceType: scope.sourceType,
      sourceId: scope.sourceId,
      chatId: scope.chatId,
      dataIds: pastRoundIds,
      includeDeleted: false,
      fields: ['dataId']
    });
    docs.forEach((doc) => {
      if (doc.dataId) liveRoundIds.add(doc.dataId);
    });
  }

  const bySeq = new Map<number, ChatSubagentRunRead>();
  const parentBySeq = new Map<number, number | undefined>();
  const validSeqs = new Set<number>();
  let latestValidRun: ChatSubagentRunRead | undefined;

  for (const run of runs) {
    bySeq.set(run.runSeq, run);
    const parentSeq = run.parentRunSeq ?? (run.runSeq > 1 ? run.runSeq - 1 : undefined);
    parentBySeq.set(run.runSeq, parentSeq);
    if (!liveRoundIds.has(run.rootChatItemDataId)) continue;
    if (parentSeq !== undefined && (parentSeq >= run.runSeq || !validSeqs.has(parentSeq))) {
      continue;
    }
    validSeqs.add(run.runSeq);
    latestValidRun = run;
  }

  const leaf =
    targetParentRunSeq !== undefined && validSeqs.has(targetParentRunSeq)
      ? bySeq.get(targetParentRunSeq)
      : latestValidRun;
  const chain: ChatSubagentRunRead[] = [];
  let cursor = leaf;
  while (cursor) {
    chain.push(cursor);
    const parentSeq = parentBySeq.get(cursor.runSeq);
    cursor = parentSeq !== undefined ? bySeq.get(parentSeq) : undefined;
  }
  return chain.reverse();
};

const runsToHistories = (runs: readonly ChatSubagentRunRead[]): ChatItemMiniType[] =>
  runs.flatMap((run) => [
    { obj: ChatRoleEnum.Human, value: run.input },
    { obj: ChatRoleEnum.AI, value: run.steps }
  ]);

const querySubSessionRuns = ({
  repo,
  scope,
  subSessionId,
  beforeRunSeq
}: {
  repo: ChatSubagentItemRepository;
  scope: SubAgentRootScope;
  subSessionId: string;
  beforeRunSeq?: number;
}) =>
  repo.findRunsBySubSession({
    teamId: scope.teamId,
    rootSourceType: scope.sourceType,
    rootSourceId: scope.sourceId,
    rootChatId: scope.chatId,
    subSessionId,
    ...(beforeRunSeq !== undefined ? { beforeRunSeq } : {})
  });

/**
 * 解析新开或 `resumeAgentId` 续跑的子 Agent 会话（纯读不写库，终态再单次落盘）：
 * - 新开直接分配 24-hex `subSessionId` 与 `runSeq = 1`，零数据库查询；
 * - 续跑 1 次查询 `findRunsBySubSession` 强校验根五元组与 `targetAppId`，按 `chatitems.deleteTime: null`
 *   与 `parentRunSeq` 校验有效因果链，并直接扁平组装 `Human/AI` 历史交由 `adapt.ts` 原生处理 `contextCheckpoint`。
 */
export const resolveSubAgentSessionForRun = async ({
  scope,
  targetAppId,
  resumeAgentId,
  deterministicSubSessionId,
  repo = injectRepo(ChatSubagentItemRepoToken)
}: {
  scope: SubAgentRootScope;
  targetAppId: string;
  resumeAgentId?: string;
  /** 阶段二跨代续跑传入按 `(runId, memoKey, callId)` 派生的确定性 24-hex 会话 ID，防重跑落出重复子 Agent 树。 */
  deterministicSubSessionId?: string;
  repo?: ChatSubagentItemRepository;
}): Promise<ResolveSubAgentSessionResult> => {
  if (!resumeAgentId) {
    const resolvedNewId =
      deterministicSubSessionId && EntityIdStringSchema.safeParse(deterministicSubSessionId).success
        ? deterministicSubSessionId
        : createEntityId();
    return { ok: true, subSessionId: resolvedNewId, runSeq: 1, histories: [] };
  }

  const parsedId = EntityIdStringSchema.safeParse(resumeAgentId);
  if (!parsedId.success) {
    return fail(
      `Invalid resumeAgentId "${resumeAgentId}". Omit resumeAgentId to start a new sub-agent.`
    );
  }
  const subSessionId = parsedId.data;

  const runs = await querySubSessionRuns({ repo, scope, subSessionId });
  if (runs.length === 0) {
    return fail(
      `Sub-agent "${subSessionId}" was not found or does not belong to the current conversation. Omit resumeAgentId to start a new sub-agent.`
    );
  }
  if (runs[0].targetAppId !== normalizeEntityId(targetAppId)) {
    return fail(
      `Sub-agent "${subSessionId}" belongs to a different sub-agent tool (targetAppId mismatch). Call the matching tool or omit resumeAgentId to start a new sub-agent.`
    );
  }

  const validRuns = await filterValidCausalRuns({ scope, runs });
  if (validRuns.length === 0) {
    return fail(
      `Sub-agent "${subSessionId}" history is no longer valid because its parent turn was deleted. Omit resumeAgentId to start a new sub-agent.`
    );
  }

  const hydratedRuns = await hydrateSubagentRuns({
    runs: validRuns,
    sourceType: scope.sourceType,
    sourceId: scope.sourceId
  });
  const runSeq = runs[runs.length - 1].runSeq + 1;
  const parentRunSeq = validRuns[validRuns.length - 1].runSeq;
  return { ok: true, subSessionId, runSeq, parentRunSeq, histories: runsToHistories(hydratedRuns) };
};

/**
 * 为 `paymentPause` 恢复续跑轮（`runSeq > 1`）重建 `runSeq < beforeRunSeq` 的有效因果链历史，
 * 避免子 `AgentNode` 尚未写入自身断点时从零历史重跑。
 */
export const loadSubAgentPriorHistories = async ({
  scope,
  targetAppId,
  subSessionId,
  beforeRunSeq,
  parentRunSeq,
  repo = injectRepo(ChatSubagentItemRepoToken)
}: {
  scope: SubAgentRootScope;
  targetAppId: string;
  subSessionId: string;
  beforeRunSeq: number;
  parentRunSeq?: number;
  repo?: ChatSubagentItemRepository;
}): Promise<ChatItemMiniType[]> => {
  if (beforeRunSeq <= 1) return [];

  const runs = await querySubSessionRuns({ repo, scope, subSessionId, beforeRunSeq });
  const priorRuns = runs.filter((run) => run.runSeq < beforeRunSeq);
  if (priorRuns.length === 0 || priorRuns[0].targetAppId !== normalizeEntityId(targetAppId)) {
    return [];
  }

  const validRuns = await filterValidCausalRuns({
    scope,
    runs: priorRuns,
    targetParentRunSeq: parentRunSeq
  });
  const hydratedRuns = await hydrateSubagentRuns({
    runs: validRuns,
    sourceType: scope.sourceType,
    sourceId: scope.sourceId
  });
  return runsToHistories(hydratedRuns);
};
