import { randomUUID } from 'node:crypto';
import type { WorkflowSkillDebugRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import type { NodeApiRequest, NodeApiResponse, NodeHttpRequest } from '../../../../types/http';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isDeployableAgentSkill } from '@fastgpt/global/core/ai/skill/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { SkillDebugChatBody } from '@fastgpt/global/core/ai/skill/api';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import {
  ChatSourceEnum,
  ChatSourceTypeEnum,
  STREAM_RESET_REQUEST_HEADER,
  STREAM_RESET_REQUEST_HEADER_ENABLED
} from '@fastgpt/global/core/chat/constants';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { concatHistories } from '@fastgpt/global/core/chat/utils';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  ChatWorkflowSseResponseSchema,
  type ChatWorkflowSseResponseType
} from '@fastgpt/global/openapi/core/chat/completion/api';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { teamFrequencyLimit, LimitTypeEnum } from '../../../../common/api/frequencyLimit';
import { getIpFromRequest } from '../../../../common/geo';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getLocale } from '../../../../common/middle/i18n';
import { jsonRes, sseErrRes } from '../../../../common/response';
import { extractCurrentTraceCarrier } from '../../../../common/tracing/client';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { assertAuthModels } from '../../../../support/permission/model/auth';
import { authSkill } from '../../../../support/permission/skill/auth';
import { resolveWorkflowRunAuthPolicy } from '../../../../support/user/team/utils';
import { skillDebugFileSelectConfig } from '@fastgpt/global/core/ai/skill/constants';
import { getChatItems } from '../../../chat/controller';
import { preChatRound, type PreChatRoundResult } from '../../../chat/utils/prepare';
import { finalizeChatStreamResponse } from '../../../chat/generationLease';
import {
  preRunSkillEditSandboxPrepareActions,
  type AgentSandboxPrepareAction
} from '../../../workflow/dispatch/ai/agent/sub/sandbox/prepare';
import { exportAuthorizedManifest } from '../../../workflow/dispatch/context/file';
import { prepareWorkflowFileQuery } from '../../../workflow/utils/fileLimits';
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '../../../workflow/dispatch/context/streamResponse';
import { getWorkflowRunTransport } from '../../../workflow/transport';
import {
  createErrorFromWorkflowTransportPayload,
  isWorkflowServiceUnavailableError,
  WorkflowServiceUnavailableError
} from '../../../workflow/transport/errors';
import {
  assertWorkflowInputWithinTransportLimit,
  createTransportLeaseCallbacks,
  resolveZombieTimeoutRound,
  runWorkflowViaTransport,
  settleUnstartedPreparedRound,
  writeZombieTimeoutStreamError
} from '../../../workflow/transport/httpRunner';
import { getRunningSkillEditSandbox } from '../../sandbox/application/skillEdit/runtime';
import { ensureSkillDebugLoopbackRegistered } from './worker';

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS);
const SKILL_DEBUG_HISTORY_LIMIT = 20;

export type SkillDebugChatStreamContextFactoryParams = {
  teamId: string;
  skillId: string;
  chatId: string;
  generationToken?: string;
  enableStreamResume?: boolean;
};

export type RunSkillDebugChatOptions = {
  agentSandboxPrepareActions?: AgentSandboxPrepareAction[];
  checkTeamFrequencyLimit: (teamId: string) => Promise<boolean>;
  createStreamResponseContext: (
    params: SkillDebugChatStreamContextFactoryParams
  ) => Promise<WorkflowStreamResponseContext>;
  workflowResponse?: NodeApiResponse;
};

/**
 * 执行与 HTTP 框架无关的 Skill 调试对话主流程（统一接入 `WorkflowRunTransport` 调度与流复用）。
 *
 * 权限、限流、护栏 ② 内存水位本机降级、轮次准备与流式消费编排在此收口，实际工作流执行由
 * BullMQ 实时 Worker（或内存高压本机降级 / Vitest Loopback）完成。
 */
export async function runSkillDebugChat({
  req,
  body,
  options
}: {
  req: NodeHttpRequest;
  body: SkillDebugChatBody;
  options: RunSkillDebugChatOptions;
}): Promise<void> {
  ensureSkillDebugLoopbackRegistered();
  const transport = getWorkflowRunTransport();
  let skillId = '';
  let streamResponseContext: WorkflowStreamResponseContext | undefined;
  let leaseHandedOff = false;
  const roundState = {
    preparedRound: undefined as PreChatRoundResult | undefined,
    sourceType: undefined as ChatSourceTypeEnum | undefined,
    sourceId: '',
    chatId: '',
    responseChatItemId: '',
    finalized: false
  };

  try {
    const {
      skillId: parsedSkillId,
      chatId,
      responseChatItemId: responseChatItemIdFromBody = getNanoid(),
      messages = [],
      modelId,
      systemPrompt = '',
      interruptId
    } = body;
    skillId = parsedSkillId;
    const chatSource = {
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId
    };

    if (!Array.isArray(messages) || messages.length === 0) {
      throw new UserError('messages is required');
    }

    const originIp = getIpFromRequest(req);

    const { teamId, tmbId, isRoot, authType, apiKeyType, skill } = await authSkill({
      req,
      authToken: true,
      authApiKey: true,
      skillId,
      per: WritePermissionVal
    });
    // Fail-closed: 仅允许已知来源、skill 类型且已就绪的技能发起调试对话，防止未知 creationStatus 在已有沙盒中继续派发。
    if (!isDeployableAgentSkill(skill)) {
      throw skill.creationError ? new UserError(skill.creationError) : SkillErrEnum.noStorage;
    }
    // Skill 编辑权限不包含任意模型的使用权限，创建对话和调用沙盒前单独校验。
    const {
      models: [modelData]
    } = await assertAuthModels({
      actor: { teamId, tmbId, isRoot },
      modelIds: [modelId],
      type: ModelTypeEnum.llm
    });

    if (!(await options.checkTeamFrequencyLimit(teamId))) {
      return;
    }

    const sandboxInstance = await getRunningSkillEditSandbox({ skillId, teamId });
    if (!sandboxInstance) {
      throw new UserError(
        'Edit debug sandbox not found. Please initialize it via /api/core/ai/skill/runtime/init first.'
      );
    }
    logger.debug('Edit debug sandbox found', { skillId, sandboxId: sandboxInstance.sandboxId });

    const chatMessages = GPTMessages2Chats({ messages });
    const userQuestion = chatMessages.pop() as UserChatItemType;
    if (!userQuestion) {
      throw new UserError('User question is empty');
    }

    const { histories } = await getChatItems({
      ...chatSource,
      chatId,
      offset: 0,
      limit: SKILL_DEBUG_HISTORY_LIMIT,
      field: 'obj value memories'
    });

    const newHistories = concatHistories(histories, chatMessages);
    const chatConfig = {
      fileSelectConfig: skillDebugFileSelectConfig
    };
    const {
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile
    } = await prepareWorkflowFileQuery({
      teamId,
      chatConfig,
      query: userQuestion.value
    });
    const workflowUserQuestion: UserChatItemType = {
      ...userQuestion,
      value: workflowQuery
    };
    assertWorkflowInputWithinTransportLimit(
      {
        userContent: workflowUserQuestion,
        extraMessages: chatMessages,
        systemPrompt
      },
      'skillDebugChat.preCheck'
    );
    const preparedRound = await preChatRound({
      ...chatSource,
      chatId,
      teamId,
      tmbId,
      source: ChatSourceEnum.test,
      userContent: workflowUserQuestion,
      responseChatItemId: responseChatItemIdFromBody,
      interruptId,
      stream: true
    });
    const runningChatId = preparedRound.chatId;
    const finalResponseChatItemId = preparedRound.responseChatItemId;
    roundState.preparedRound = preparedRound;
    roundState.sourceType = chatSource.sourceType;
    roundState.sourceId = chatSource.sourceId;
    roundState.chatId = runningChatId;
    roundState.responseChatItemId = finalResponseChatItemId;

    if (preparedRound.stopped) {
      streamResponseContext = await options.createStreamResponseContext({
        teamId,
        skillId,
        chatId: runningChatId,
        enableStreamResume: false
      });
      streamResponseContext.responseWrite(workflowSseEvent.answerStop());
      streamResponseContext.responseWrite(workflowSseEvent.done(SseResponseEventEnum.answer));
      return;
    }

    const runId = preparedRound.runId || randomUUID();
    const epoch = preparedRound.epoch ?? 1;
    const leaseValue = preparedRound.getGenerationLeaseValue?.();
    const leaseRecovery = preparedRound.getGenerationLeaseRecovery?.();
    const authorizedFiles = exportAuthorizedManifest({
      query: workflowQuery,
      histories: newHistories,
      checkpoint: preparedRound.activeCheckpoint,
      scope: {
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        uid: tmbId,
        chatId: runningChatId
      }
    });

    // 若调用方注入了本地 prepareActions（如 pro/admin 同步内置 Skill 到远端编辑沙箱），
    // 在 HTTP 侧（持有本地内置文件）前置执行并提取可序列化的 skillScanDirectories 透传给 Worker。
    const skillScanDirectories =
      options.agentSandboxPrepareActions && options.agentSandboxPrepareActions.length > 0
        ? await preRunSkillEditSandboxPrepareActions({
            skillId,
            chatId: runningChatId,
            prepareActions: options.agentSandboxPrepareActions
          })
        : undefined;

    const traceCarrier = extractCurrentTraceCarrier();
    const runInput: WorkflowSkillDebugRunInput = {
      kind: 'skillDebug',
      runId,
      epoch,
      teamId,
      tmbId,
      uid: tmbId,
      chatId: runningChatId,
      responseChatItemId: finalResponseChatItemId,
      stream: true,
      enqueuedAt: Date.now(),
      shouldPersistChatRound: preparedRound.shouldPersistChatRound,
      shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
      ...(preparedRound.chatEpochArmed !== undefined
        ? { chatEpochArmed: preparedRound.chatEpochArmed }
        : {}),
      ...(req.headers[STREAM_RESET_REQUEST_HEADER] === STREAM_RESET_REQUEST_HEADER_ENABLED
        ? { supportsStreamReset: true }
        : {}),
      shouldGenerateTitle: false,
      hasVerifiedMember: true,
      authPolicy: resolveWorkflowRunAuthPolicy({
        isRoot,
        authType,
        apiKeyType
      }),
      ...(preparedRound.activeCheckpoint
        ? { activeCheckpoint: preparedRound.activeCheckpoint }
        : {}),
      ...(preparedRound.answeringInterrupt
        ? { answeringInterrupt: preparedRound.answeringInterrupt }
        : {}),
      requestContext: {
        ...traceCarrier,
        lang: getLocale(req),
        ...(typeof req.headers.origin === 'string' ? { requestOrigin: req.headers.origin } : {}),
        ...(originIp ? { originIp } : {}),
        ...(typeof req.headers['x-request-id'] === 'string'
          ? { requestId: req.headers['x-request-id'] }
          : {})
      },
      ...(leaseValue && leaseRecovery
        ? {
            lease: {
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: skillId,
              chatId: runningChatId,
              expectedValue: leaseValue,
              recovery: leaseRecovery
            }
          }
        : {}),
      entryModerationChecked: preparedRound.entryModerationChecked ?? {
        queryChecked: true,
        variablesChecked: false
      },
      authorizedFiles,
      maxFileAmount,
      maxBytesPerFile,
      userContent: workflowUserQuestion,
      ...(chatMessages.length > 0 ? { extraMessages: chatMessages } : {}),
      historyLimit: SKILL_DEBUG_HISTORY_LIMIT,
      skillId,
      skillName: skill.name,
      modelId: modelData.modelId,
      systemPrompt,
      isRoot,
      ...(skillScanDirectories && skillScanDirectories.length > 0 ? { skillScanDirectories } : {})
    };

    const ensureStreamContext = async () => {
      if (streamResponseContext) return streamResponseContext;
      streamResponseContext = await options.createStreamResponseContext({
        teamId,
        skillId,
        chatId: runningChatId,
        enableStreamResume: false,
        ...(preparedRound.generationToken !== undefined
          ? { generationToken: preparedRound.generationToken }
          : {})
      });
      return streamResponseContext;
    };

    const targetRes = options.workflowResponse ?? {
      closed: false,
      writableEnded: false,
      destroyed: false,
      on: () => undefined,
      once: () => undefined,
      off: () => undefined
    };

    await runWorkflowViaTransport({
      input: runInput,
      transport,
      stream: true,
      req,
      res: targetRes,
      canReadModerationRecords: true,
      leaseTarget:
        preparedRound.shouldPersistChatRound && leaseValue
          ? {
              sourceType: ChatSourceTypeEnum.skillEdit,
              sourceId: skillId,
              chatId: runningChatId,
              roundToken: preparedRound.generationToken
            }
          : undefined,
      ...createTransportLeaseCallbacks({
        preparedRound,
        leaseValue,
        setLeaseHandedOff: (handedOff) => {
          leaseHandedOff = handedOff;
        }
      }),
      onCancelUnstartedRound: async (cancelError) => {
        roundState.finalized = true;
        await settleUnstartedPreparedRound({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId,
          chatId: runningChatId,
          responseChatItemId: finalResponseChatItemId,
          preparedRound,
          error: cancelError
        });
      },
      onStarted: async () => {
        await ensureStreamContext();
      },
      writeSseItem: (item) =>
        streamResponseContext?.responseWrite({
          event: item.event as SseResponseEventEnum | undefined,
          data: item.data
        }),
      onDirtyStreamReset: async (dirtyError) => {
        roundState.finalized = true;
        const ctx = await ensureStreamContext();
        ctx.writeStreamError(dirtyError);
      },
      onTerminal: async ({ terminal }) => {
        roundState.finalized = true;
        const ctx = await ensureStreamContext();
        if (terminal.status === 'error') {
          ctx.writeStreamError(createErrorFromWorkflowTransportPayload(terminal.error));
          return;
        }
        if (terminal.truncated) {
          ctx.writeStreamError(
            new WorkflowServiceUnavailableError({
              reason: 'stream_truncated',
              message: 'Workflow stream output was truncated'
            })
          );
          return;
        }
        ctx.responseWrite(
          workflowSseEvent.done(
            (terminal.doneEvent as SseResponseEventEnum | undefined) ?? SseResponseEventEnum.answer
          )
        );
      },
      onZombieTimeout: async ({ epoch: liveEpoch }) => {
        roundState.finalized = true;
        const recovery = await resolveZombieTimeoutRound({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId,
          chatId: runningChatId,
          responseChatItemId: finalResponseChatItemId,
          shouldPersistChatRound: preparedRound.shouldPersistChatRound,
          shouldFinalizePreparedRound: preparedRound.shouldFinalizePreparedRound,
          runId,
          epoch: liveEpoch
        });
        const ctx = await ensureStreamContext();
        writeZombieTimeoutStreamError({ ctx, recovery });
      }
    });
  } catch (err: any) {
    const { preparedRound } = roundState;
    if (
      !roundState.finalized &&
      !leaseHandedOff &&
      preparedRound?.shouldPersistChatRound &&
      roundState.sourceType &&
      roundState.sourceId &&
      roundState.chatId
    ) {
      await settleUnstartedPreparedRound({
        sourceType: roundState.sourceType,
        sourceId: roundState.sourceId,
        chatId: roundState.chatId,
        responseChatItemId: roundState.responseChatItemId,
        preparedRound,
        error: err
      });
    }

    if (!streamResponseContext) throw err;

    streamResponseContext.writeStreamError(err);
  } finally {
    // runner 统一等待流清理并按需释放未移交的 HTTP 租约，HTTP 响应仍由调用方关闭。
    await finalizeChatStreamResponse({
      flushResume: () => streamResponseContext?.flushResume(),
      releaseGenerationLease: () =>
        leaseHandedOff ? undefined : roundState.preparedRound?.releaseGenerationLease?.()
    });
  }
}

/**
 * Next API 的 Skill 调试适配器。
 *
 * 保留既有接口行为，并把 Node 响应相关的限流 header、SSE 初始化和结束动作
 * 注入通用 runner，保留现有路由签名、限流策略和响应格式。
 */
export async function handleSkillDebugChat({
  req,
  res,
  body,
  options = {}
}: {
  req: NodeApiRequest;
  res: NodeApiResponse;
  body: SkillDebugChatBody;
  options?: {
    agentSandboxPrepareActions?: AgentSandboxPrepareAction[];
  };
}): Promise<ChatWorkflowSseResponseType> {
  try {
    await runSkillDebugChat({
      req,
      body,
      options: {
        agentSandboxPrepareActions: options.agentSandboxPrepareActions,
        checkTeamFrequencyLimit: (teamId) =>
          teamFrequencyLimit({ teamId, type: LimitTypeEnum.chat, res }),
        createStreamResponseContext: ({
          teamId,
          skillId,
          chatId,
          generationToken,
          enableStreamResume
        }) =>
          createWorkflowStreamResponseContext({
            req,
            res,
            stream: true,
            detail: true,
            teamId,
            sourceType: ChatSourceTypeEnum.skillEdit,
            sourceId: skillId,
            chatId,
            generationToken,
            responseId: chatId,
            showNodeStatus: true,
            enableStreamResume
          }),
        workflowResponse: res
      }
    });
  } catch (error) {
    if (isWorkflowServiceUnavailableError(error) && !res.headersSent) {
      jsonRes(res, { code: 503, error });
    } else {
      sseErrRes(res, error);
    }
  }

  // 限流适配器可能已写入并结束 429 响应，避免重复结束同一个响应。
  if (!res.writableEnded) res.end();

  // SSE 内容已经直接写入 res；返回值仅用于让路由类型和 OpenAPI 共用同一响应契约。
  return ChatWorkflowSseResponseSchema.parse('');
}
