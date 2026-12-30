import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import type { NextApiRequest, NextApiResponse } from 'next';
import { openAppUsage } from '@fastgpt/service/support/wallet/usage/run';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { NextAPI } from '@/service/middleware/entry';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  createWorkflowCheckpointContext,
  ROOT_WORKFLOW_SCOPE_PATH
} from '@fastgpt/service/core/workflow/checkpoint/context';
import { WORKFLOW_INTERRUPT_EXPIRED_ERROR } from '@fastgpt/service/core/workflow/checkpoint/service';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  WorkflowDebugBodySchema,
  WorkflowDebugResponseSchema,
  type WorkflowDebugResponse
} from '@fastgpt/global/openapi/core/workflow/api';
import {
  composeDebugNodeResponseMap,
  getWorkflowFinalResponseData
} from '@/service/core/workflow/nodeResponse';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { prepareAppWorkflowResources } from '@fastgpt/service/core/app/resource/service';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { assertNodesTeamSecretAccess } from '@fastgpt/service/core/plugin/secret/nodeGuard';
import {
  containsMaskedSecretValue,
  hydrateClientWorkflowSecrets,
  maskWorkflowNodesSecretsForDetail
} from '@fastgpt/service/core/app/tool/secretConfig';
import { resolveInlineHttpToolSetBaseUrls } from '@fastgpt/service/core/app/tool/toolSetSecrets';
import { maskChatPasswordVariables } from '@fastgpt/service/core/chat/utils';
import {
  persistWorkflowDebugPasswordVariables,
  resolveWorkflowDebugRequestVariables
} from '@fastgpt/service/core/workflow/debug/passwordVariables';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';

async function handler(req: NextApiRequest, res: NextApiResponse): Promise<WorkflowDebugResponse> {
  const {
    nodes = [],
    edges = [],
    variables = {},
    appId,
    query = [],
    history = [],
    chatConfig,
    usageId,
    chatId: debugChatId,
    interruptId,
    debugCheckpoint
  } = parseApiInput({ req, bodySchema: WorkflowDebugBodySchema }).body;

  /* user auth */
  const [{ tmbId, isRoot }, { app }] = await Promise.all([
    authCert({
      req,
      authToken: true
    }),
    // 工作流调试会执行用户传入的节点定义（包括代码节点），需要写入权限
    authApp({ req, authToken: true, appId, per: WritePermissionVal })
  ]);
  // 兼容未传 chatConfig 的旧客户端；仅在缺省 chatConfig、存在脱敏占位回填或含团队托管密钥时按需加载一次草稿。
  let draftWorkflowPromise: ReturnType<typeof getAppDraftWorkflow> | undefined;
  const loadDraftWorkflow = () => {
    if (!draftWorkflowPromise) {
      draftWorkflowPromise = getAppDraftWorkflow(appId, app);
    }
    return draftWorkflowPromise;
  };
  const isContinuation = Boolean(usageId);
  const pluginInputs = getWorkflowToolInputsFromStoreNodes(nodes);
  const needsDraftForSecrets =
    containsMaskedSecretValue(nodes) ||
    containsMaskedSecretValue(chatConfig) ||
    (!isContinuation && containsMaskedSecretValue(variables));
  const draftWorkflow =
    chatConfig === undefined || needsDraftForSecrets ? await loadDraftWorkflow() : undefined;
  const workflowChatConfig = chatConfig ?? draftWorkflow?.chatConfig;
  const resolvedHttpToolSetBaseUrls = needsDraftForSecrets
    ? await resolveInlineHttpToolSetBaseUrls({
        nodes,
        previousNodes: draftWorkflow?.nodes
      })
    : undefined;
  // 仅校验客户端实际提交的 nodes 与 chatConfig，避免误把库中草稿自带的 chatConfig 密文当作客户端输入拒绝。
  hydrateClientWorkflowSecrets({
    nodes,
    previousNodes: draftWorkflow?.nodes,
    chatConfig,
    previousChatConfig: draftWorkflow?.chatConfig,
    resolvedHttpToolSetBaseUrls
  });
  const sanitizedVariables = await resolveWorkflowDebugRequestVariables({
    tmbId,
    appId: String(app._id),
    sessionId: usageId,
    incomingVariables: variables,
    variableConfig: workflowChatConfig?.variables,
    pluginInputs
  });
  await assertNodesTeamSecretAccess({
    nodes,
    loadPreviousNodes: async () => (await loadDraftWorkflow()).nodes,
    teamId: String(app.teamId),
    tmbId
  });

  const normalizedInterruptId = interruptId?.trim() || undefined;
  // 未显式传 interruptId 且 query 为空时表示用户在调试画布点击非交互节点的「下一步」，仅保留 carryover 不误消费队列头中断。
  const shouldAnswerInterrupt = Boolean(normalizedInterruptId || query.length > 0);
  const answeringInterrupt =
    debugCheckpoint && shouldAnswerInterrupt
      ? normalizedInterruptId
        ? debugCheckpoint.pendingInterrupts.find(
            (entry) => entry.interruptId === normalizedInterruptId
          )
        : debugCheckpoint.pendingInterrupts[0]
      : undefined;
  if (normalizedInterruptId && !answeringInterrupt) {
    throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
  }
  const checkpointContext = createWorkflowCheckpointContext(
    debugCheckpoint
      ? {
          checkpoint: debugCheckpoint,
          answeringInterrupt: answeringInterrupt ?? null
        }
      : undefined
  );

  const newUsageId = await openAppUsage({
    action: 'debugNode',
    appName: app.name,
    usageId,
    appId: app._id,
    teamId: app.teamId,
    tmbId
  });
  const responseChatItemId = getNanoid();
  const resources = await prepareAppWorkflowResources({
    appId,
    nodes,
    chatConfig: workflowChatConfig,
    teamId: String(app.teamId),
    tmbId,
    isRoot
  });
  const resourceContext = createWorkflowResourceContext({
    resources,
    teamId: String(app.teamId),
    isRoot
  });
  const {
    query: workflowQuery,
    maxFileAmount,
    maxBytesPerFile
  } = await prepareWorkflowFileQuery({
    teamId: String(app.teamId),
    chatConfig: workflowChatConfig,
    query
  });

  /* start process */
  const { debugResponse, newVariables, flatNodeResponses, workflowSuspendResult } =
    await dispatchWorkFlow({
      res,
      lang: getLocale(req),
      requestOrigin: req.headers.origin,
      mode: 'debug',
      uid: tmbId,
      usageId: newUsageId,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(app._id),
        name: app.name,
        teamId: app.teamId,
        tmbId: app.tmbId
      },
      runningUserInfo: {
        ...(await getRunningUserInfoByTmbId(tmbId)),
        hasVerifiedMember: true
      },
      chatId: debugChatId ?? getNanoid(),
      responseChatItemId,
      runtimeNodes: nodes,
      runtimeEdges: edges,
      checkpointContext,
      debugResumeNodeIds: debugCheckpoint?.debugResumeNodeIds,
      debugSchedule: debugCheckpoint?.schedule,
      variables: sanitizedVariables,
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile,
      chatConfig: workflowChatConfig,
      histories: history,
      stream: false,
      nodeResponseWriteConfig: {
        persistToDb: false,
        retainInMemory: true
      },
      resourceContext
    });
  if (debugResponse?.scheduleError) throw new UserError(debugResponse.scheduleError);
  await persistWorkflowDebugPasswordVariables({
    tmbId,
    appId: String(app._id),
    sessionId: newUsageId,
    newVariables,
    variableConfig: workflowChatConfig?.variables,
    pluginInputs,
    isContinuation
  });
  const nodeResponses = composeDebugNodeResponseMap({
    detailTree: getWorkflowFinalResponseData({
      flatNodeResponses,
      shouldCollect: true
    }),
    currentNodeResponses: debugResponse?.nodeResponses ?? {}
  });

  // 画布仍负责保存输出值。调度游标仅携带轮次和信号，无交互的中间步骤也需要回传。
  const nextDebugCheckpoint = (() => {
    if (!workflowSuspendResult || workflowSuspendResult.pendingInterrupts.length === 0) {
      return debugResponse?.schedule
        ? { scopes: {}, pendingInterrupts: [], schedule: debugResponse.schedule }
        : undefined;
    }
    const nestedScopes = Object.fromEntries(
      Object.entries(workflowSuspendResult.scopes).filter(
        ([scopePath]) => scopePath !== ROOT_WORKFLOW_SCOPE_PATH
      )
    );
    const pausedRootNodeIds = [
      ...new Set([
        ...Object.keys(
          workflowSuspendResult.scopes[ROOT_WORKFLOW_SCOPE_PATH]?.dag?.pausedNodes ?? {}
        ),
        ...Object.entries(debugResponse?.nodeResponses ?? {})
          .filter(([, item]) => Boolean(item.interactiveResponse))
          .map(([nodeId]) => nodeId)
      ])
    ];
    const nextResumeNodeIds =
      pausedRootNodeIds.length > 0
        ? pausedRootNodeIds
        : [...new Set(workflowSuspendResult.pendingInterrupts.map((item) => item.rootEntryNodeId))];

    return {
      schedule: debugResponse?.schedule,
      scopes: nestedScopes,
      pendingInterrupts: workflowSuspendResult.pendingInterrupts,
      ...(nextResumeNodeIds.length > 0 ? { debugResumeNodeIds: nextResumeNodeIds } : {})
    };
  })();

  const safeMemoryNodes = structuredClone(debugResponse?.memoryNodes ?? []);
  maskWorkflowNodesSecretsForDetail(safeMemoryNodes);
  const safeNewVariables =
    maskChatPasswordVariables({
      variables: newVariables,
      variableConfig: workflowChatConfig?.variables,
      pluginInputs
    }) ?? newVariables;

  return WorkflowDebugResponseSchema.parse({
    ...debugResponse!,
    memoryNodes: safeMemoryNodes,
    // 旧画布读取该数组，新调试只通过 debugCheckpoint.schedule 恢复。
    skipNodeQueue: [],
    nodeResponses,
    newVariables: safeNewVariables,
    usageId: newUsageId,
    ...(nextDebugCheckpoint ? { debugCheckpoint: nextDebugCheckpoint } : {})
  });
}

export default NextAPI(handler);
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '20mb'
    },
    responseLimit: '20mb'
  }
};
