import { randomUUID } from 'node:crypto';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import { updateChatPublishSource } from '../publishSource/service';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { ChatEntryModerationError } from '@fastgpt/global/core/chat/error';
import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { isModerationBlockErrorMessage } from '@fastgpt/global/core/plugin/moderation/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { WorkflowCheckpointDomainDTO } from '@fastgpt/dal/db/repos/workflowCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type {
  InteractiveAction,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ClientSession } from '../../../common/mongo';
import { mongoSessionRun } from '../../../common/mongo/sessionRun';
import { writePrimary } from '../../../common/mongo/utils';
import { MongoChatItem } from '../chatItemSchema';
import { MongoChat } from '../chatSchema';
import { validateChatRoundDataIds } from './dataIdValidation';
import { canWriteGeneratedTitle, syncGeneratedChatTitleFromUserContent } from '../title';
import { buildChatSourceQuery, buildChatSourceWriteFields, type ChatSourceParams } from '../source';
import { tryStartChatGenerationLease } from '../generationLease';
import { createChatStopController, delAgentRuntimeStopSign } from '../stop';
import { checkEntryModeration, markEntryModerationChecked } from '../../plugin/moderation/entry';
import { persistChatFiles } from './persistChatFiles';
import { normalizeChatItemsInteractive } from '../interactiveCard';
import {
  WORKFLOW_INTERRUPT_EXPIRED_ERROR,
  workflowCheckpointService,
  type WorkflowCheckpointService
} from '../../workflow/checkpoint/service';

export const NO_RECORD_CHAT_ID = 'NO_RECORD_HISTORIES';

/** 判断当前 chatId 是否为不落库的运行标记。 */
export const isSkipSaveChatId = (chatId?: string) => chatId === NO_RECORD_CHAT_ID;

const resolvePreChatRoundChatId = (chatId?: string) =>
  chatId === NO_RECORD_CHAT_ID ? chatId : chatId || getNanoid(24);

/**
 * 清理用户消息里的文件临时 URL，只保留 file key 参与持久化。
 *
 * 文件已经通过 key 持久化，URL 可能带 TTL 或签名信息，写入 chat item 会导致历史记录中保存
 * 过期访问地址。
 */
export const stripUserContentFileUrls = (userContent: UserChatItemType & { dataId?: string }) => {
  userContent.value.forEach((item) => {
    if (item.file?.key) {
      item.file.url = '';
    }
  });
};

export type EnsurePendingChatRoundParams = ChatSourceParams & {
  chatId: string;
  teamId: string;
  tmbId: string;
  userContent: UserChatItemType & { dataId?: string };
  responseChatItemId: string;
};

export type PrepareChatRoundParams = ChatSourceParams & {
  chatId: string;
  teamId: string;
  tmbId: string;
  source: `${ChatSourceEnum}`;
  publishSource?: ChatPublishSourceType;
  sourceName?: string;
  outLinkUid?: string;
  userContent: UserChatItemType & { dataId?: string };
  responseChatItemId: string;
};

export type PrepareChatRoundResult = {
  shouldGenerateTitle: boolean;
};

export type PreChatRoundParams = Omit<PrepareChatRoundParams, 'chatId' | 'responseChatItemId'> & {
  chatId?: string;
  responseChatItemId?: string;
  /** 可选：客户端显式提交的目标中断 ID；过期或不匹配时抛 UserError，不静默降级。 */
  interruptId?: string;
  /** 可选：显式放弃当前挂起交互断点（'cancel'），删除断点后按普通新轮次执行。 */
  interruptAction?: InteractiveAction;
  /** 可选：是否从持久化断点表解析活跃交互断点，默认 true；单轮无交互入口可传 false 跳过点查。 */
  resolveInteractiveCheckpoint?: boolean;
  /** 可选：注入自定义断点服务实例（供单测隔离使用）。 */
  checkpointService?: WorkflowCheckpointService;
  variables?: Record<string, any>;
  requestId?: string;
  fixedTitle?: string;
  /** Chat Test 调试本轮节点沙盒开关；仅在 test 来源 preChat 建/改会话时同步落库。 */
  appSandboxEnabled?: boolean;
  /** 固定标题语言；无请求上下文的入口缺省并由标题模块回退 zh-CN。 */
  locale?: localeType;
};

export type PreChatRoundResult = {
  publishSource?: ChatPublishSourceType;
  chatId: string;
  responseChatItemId: string;
  /** 本轮生成租约 token，供流恢复镜像绑定同一轮次；不持久化。 */
  generationToken?: string;
  /** 请求退出时释放独立续租；不持久化或向 workflow 传递租约身份。 */
  releaseGenerationLease?: () => Promise<void>;
  shouldPersistChatRound: boolean;
  shouldFinalizePreparedRound: boolean;
  /** 入口审核等待期间已被主动停止，本轮未写入任何持久化记录且租约已释放。 */
  stopped?: boolean;
  titleGeneration?: Promise<string | undefined>;
  /** 持锁后从 workflow_checkpoints 解析出的权威活跃断点（仅恢复轮次返回）。 */
  activeCheckpoint?: WorkflowCheckpointDomainDTO;
  /** 本轮正在回答的队首或指定待处理中断项（仅恢复轮次返回）。 */
  answeringInterrupt?: PendingInterruptEntry;
};

/**
 * 读取预创建 Human/AI chat items 的 dataId。
 *
 * 新运行要求 prepare 阶段已经为本轮 Human/AI 创建同一个 dataId；缺失说明调用方绕过了
 * preChatRound 或传入内容被错误覆盖，应直接失败，避免后续误写新记录。
 */
export const getPreparedRoundDataIds = ({
  userContent,
  aiContent
}: {
  userContent: UserChatItemType & { dataId?: string };
  aiContent: AIChatItemType & { dataId?: string };
}) => {
  if (!userContent.dataId) {
    throw new Error('Pending chat round human dataId is missing');
  }
  if (!aiContent.dataId) {
    throw new Error('Pending chat round ai dataId is missing');
  }

  return {
    humanDataId: userContent.dataId,
    aiDataId: aiContent.dataId
  };
};

/**
 * 预创建一轮可保存的 Human/AI chat items。
 *
 * 这里使用严格 create，不再使用 upsert。调用方必须先确认 AI dataId 未被使用；
 * Human 和 AI 使用同一个 roundDataId，便于客户端与服务端用一轮消息 ID 对齐。
 */
export const prepareChatRound = async (
  params: PrepareChatRoundParams
): Promise<PrepareChatRoundResult> => {
  const { chatId, teamId, tmbId, responseChatItemId } = params;
  const chatSource = {
    sourceType: params.sourceType,
    sourceId: params.sourceId
  };
  const sourceWriteFields = buildChatSourceWriteFields(chatSource);

  if (isSkipSaveChatId(chatId)) {
    return {
      shouldGenerateTitle: false
    };
  }

  params.userContent.dataId = responseChatItemId;
  const userPayload: UserChatItemType & { dataId: string; obj: typeof ChatRoleEnum.Human } = {
    ...params.userContent,
    value: params.userContent.value.map((item) => ({
      ...item,
      ...(item.file?.key ? { file: { ...item.file, url: '' } } : {})
    })),
    dataId: responseChatItemId,
    obj: ChatRoleEnum.Human
  };

  const aiPlaceholder: AIChatItemType & { dataId: string } = {
    dataId: responseChatItemId,
    obj: ChatRoleEnum.AI,
    value: []
  };

  let shouldGenerateTitle = false;

  await mongoSessionRun(async (session) => {
    const previousChat = await MongoChat.findOne({ ...buildChatSourceQuery(chatSource), chatId })
      .select('title customTitle')
      .session(session)
      .lean();
    if (!previousChat) throw new Error(`Chat was not initialized by preChatRound: ${chatId}`);

    shouldGenerateTitle = canWriteGeneratedTitle(previousChat);

    await sealLegacyTailInteractiveInTx({
      ...chatSource,
      chatId,
      session
    });

    await MongoChatItem.create(
      [
        {
          teamId,
          tmbId,
          chatId,
          ...sourceWriteFields,
          ...userPayload
        },
        {
          teamId,
          tmbId,
          chatId,
          ...sourceWriteFields,
          ...aiPlaceholder
        }
      ],
      { session, ordered: true, ...writePrimary }
    );

    // Human 消息已在此事务内首次持久化，必须同事务转正其携带的附件：
    // 若附件已被 Cron 认领待删则中止提交，避免后续工作流执行期/失败后留下指向已删对象的消息引用。
    await persistChatFiles({
      contents: [userPayload],
      session
    });
  });

  return {
    shouldGenerateTitle
  };
};

/** 追加新普通轮次前仅投影交互子字段定格尾部升级前无 status 旧卡，按下标更新以保留兄弟字段并避免大字段回传。 */
export const sealLegacyTailInteractiveInTx = async ({
  sourceType,
  sourceId,
  chatId,
  session
}: ChatSourceParams & { chatId: string; session?: ClientSession }) => {
  const tailItem = await MongoChatItem.findOne(
    { ...buildChatSourceQuery({ sourceType, sourceId }), chatId, deleteTime: null },
    { _id: 1, dataId: 1, obj: 1, 'value.interactive': 1, 'value.displayOnly': 1 }
  )
    .sort({ _id: -1 })
    .session(session ?? null)
    .lean();
  if (
    tailItem?.obj !== ChatRoleEnum.AI ||
    !Array.isArray(tailItem.value) ||
    !tailItem.value.some(
      (item) => isPlainRecord(item.interactive) && typeof item.interactive.status !== 'string'
    )
  ) {
    return;
  }

  const [sealed] = normalizeChatItemsInteractive({ histories: [tailItem], hasMoreNext: false });
  if (sealed?.obj !== ChatRoleEnum.AI) return;

  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  tailItem.value.forEach((item, idx) => {
    if (!isPlainRecord(item.interactive) || typeof item.interactive.status === 'string') return;
    const nextCard = sealed.value[idx]?.interactive;
    if (nextCard) {
      $set[`value.${idx}.interactive`] = nextCard;
    } else {
      $unset[`value.${idx}.interactive`] = '';
    }
  });
  const update = {
    ...(Object.keys($set).length > 0 ? { $set } : {}),
    ...(Object.keys($unset).length > 0 ? { $unset } : {})
  };
  if (Object.keys(update).length > 0) {
    await MongoChatItem.updateOne({ _id: tailItem._id }, update, { session });
  }
};

/** 按 aiChatItemDataId 与 interruptIds 原子更新持久化交互卡片状态（支持事务 session，免整条消息读写）。 */
export const updateChatItemInteractiveCardStatus = async ({
  sourceType,
  sourceId,
  chatId,
  aiChatItemDataId,
  interruptIds,
  fromStatus,
  toStatus,
  pendingInterruptCount,
  session
}: ChatSourceParams & {
  chatId: string;
  aiChatItemDataId: string;
  interruptIds: readonly string[];
  fromStatus: InteractiveCardStatus;
  toStatus: InteractiveCardStatus;
  pendingInterruptCount?: number;
  session?: ClientSession;
}) => {
  if (interruptIds.length === 0) return;
  await MongoChatItem.updateOne(
    {
      ...buildChatSourceQuery({ sourceType, sourceId }),
      chatId,
      dataId: aiChatItemDataId,
      obj: ChatRoleEnum.AI,
      deleteTime: null
    },
    pendingInterruptCount && pendingInterruptCount > 1
      ? {
          $set: {
            'value.$[card].interactive.status': toStatus,
            'value.$[card].interactive.pendingInterruptCount': pendingInterruptCount
          }
        }
      : {
          $set: { 'value.$[card].interactive.status': toStatus },
          $unset: { 'value.$[card].interactive.pendingInterruptCount': '' }
        },
    {
      arrayFilters: [
        {
          'card.interactive.interruptId': { $in: [...interruptIds] },
          'card.interactive.status': fromStatus
        }
      ],
      session
    }
  );
};

/**
 * 业务入口进入 workflow 前的唯一准备方法。
 *
 * 先抢占 Redis 生成租约，持锁后再从 workflow_checkpoints 解析权威活跃断点：
 * - 显式传入已过期或不匹配的 interruptId 时立即抛 UserError 并释放租约，绝不静默降级为普通对话；
 * - submit 续跑先校验承载 AI 消息（deleteTime: null）存在，再通过租约句柄原子更新 recovery 为 reusePreviousAi；
 * - query 续跑与普通新轮次预创建 Human/AI 占位记录，准备失败立即释放已获取的租约。
 */
export const preChatRound = async (params: PreChatRoundParams): Promise<PreChatRoundResult> => {
  const chatId = resolvePreChatRoundChatId(params.chatId);
  const responseChatItemId = params.responseChatItemId || getNanoid(24);
  const shouldPersistChatRound = !isSkipSaveChatId(chatId);
  const shouldResolveCheckpoint = params.resolveInteractiveCheckpoint ?? true;
  const checkpointService = params.checkpointService ?? workflowCheckpointService;

  const runEntryModerationWithStop = async (
    moderationResponseChatItemId: string
  ): Promise<{ stopped: boolean }> => {
    const entryStopController = await createChatStopController({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId
    });
    let stopped = false;
    try {
      try {
        await checkEntryModeration({
          query: params.userContent.value,
          variables: params.variables,
          signal: entryStopController.stopSignal,
          context: {
            teamId: params.teamId,
            tmbId: params.tmbId,
            appId: params.sourceId,
            chatId,
            responseChatItemId: moderationResponseChatItemId,
            requestId: params.requestId
          }
        });
      } catch (error) {
        if (error instanceof UserError && isModerationBlockErrorMessage(error.message)) {
          throw new ChatEntryModerationError(error.message);
        }
        throw error;
      }

      stopped = entryStopController.checkIsStopping();
      if (!stopped) {
        markEntryModerationChecked({
          chatId,
          responseChatItemId: moderationResponseChatItemId,
          variablesChecked: params.variables !== undefined
        });
      }
      return { stopped };
    } finally {
      if (stopped) {
        // 入口审核阶段已被主动停止，不再进入执行阶段；释锁前立即清理本轮停止标记，避免污染下一轮。
        await entryStopController.cleanup();
      } else {
        // 审核通过时仅关闭当前监听器，保留紧邻写入的停止标记供下游执行阶段读取。
        entryStopController.dispose();
      }
    }
  };

  if (!shouldPersistChatRound) {
    if (params.interruptId?.trim() && params.interruptAction !== 'cancel') {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    // 不落库的入口没有 lease，先在入口审核前重置上一轮遗留信号，再监听本轮审核期间的停止请求。
    await delAgentRuntimeStopSign({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId
    });
    const { stopped } = await runEntryModerationWithStop(responseChatItemId);
    return {
      chatId,
      responseChatItemId,
      shouldPersistChatRound: false,
      shouldFinalizePreparedRound: false,
      ...(stopped ? { stopped: true } : {})
    };
  }

  // 1. 先抢占生成租约并按快照清理上一轮遗留停止标记，持锁后再读取权威断点。
  const generationToken = randomUUID();
  const lease = await tryStartChatGenerationLease({
    sourceType: params.sourceType,
    sourceId: params.sourceId,
    chatId,
    responseChatItemId,
    leaseToken: generationToken
  });
  if (!lease) throw ChatErrEnum.chatIsGenerating;

  try {
    // 2. 持锁后读取权威断点（interruptAction === 'cancel' 留待入口审核通过后再删除，避免审核拦截误删断点）。
    const resolvedCheckpoint =
      shouldResolveCheckpoint && params.interruptAction !== 'cancel'
        ? await checkpointService.resolveActiveForResume({
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            chatId,
            teamId: params.teamId,
            interruptId: params.interruptId
          })
        : ({ kind: 'none' } as const);

    if (
      resolvedCheckpoint.kind === 'resume' &&
      resolvedCheckpoint.answeringInterrupt.continuationMode === 'submit'
    ) {
      const { checkpoint, answeringInterrupt } = resolvedCheckpoint;
      const previousAiItem = await MongoChatItem.findOne(
        {
          ...buildChatSourceQuery({ sourceType: params.sourceType, sourceId: params.sourceId }),
          chatId,
          dataId: checkpoint.aiChatItemDataId,
          obj: ChatRoleEnum.AI,
          deleteTime: null
        },
        'dataId'
      )
        .lean()
        .exec();

      if (!previousAiItem?.dataId) {
        throw new Error(`Interactive continue chat item not found: ${chatId}`);
      }

      // 原子将本轮租约 recovery 切为 reusePreviousAi，保持 409 冲突恢复目标与后续续租/释放 token 一致。
      await lease.updateRecovery({ reusePreviousAi: true });

      const { stopped: stoppedDuringEntryModeration } = await runEntryModerationWithStop(
        previousAiItem.dataId
      );
      if (stoppedDuringEntryModeration) {
        await lease.release();
        return {
          chatId,
          responseChatItemId: previousAiItem.dataId,
          shouldPersistChatRound: false,
          shouldFinalizePreparedRound: false,
          stopped: true
        };
      }

      // 交互续跑复用原 AI，先确认记录有效，再在 preChat 中记录本次来源。
      const publishSource = await updateChatPublishSource({ ...params, chatId });

      return {
        chatId,
        responseChatItemId: previousAiItem.dataId,
        generationToken,
        releaseGenerationLease: lease.release,
        publishSource,
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: false,
        activeCheckpoint: checkpoint,
        answeringInterrupt
      };
    }

    const { stopped: stoppedDuringEntryModeration } =
      await runEntryModerationWithStop(responseChatItemId);
    if (stoppedDuringEntryModeration) {
      await lease.release();
      return {
        chatId,
        responseChatItemId,
        shouldPersistChatRound: false,
        shouldFinalizePreparedRound: false,
        stopped: true
      };
    }

    if (shouldResolveCheckpoint && params.interruptAction === 'cancel') {
      const cancelResult = await checkpointService.resolveActiveForResume({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatId,
        teamId: params.teamId,
        interruptId: params.interruptId,
        interruptAction: 'cancel'
      });
      if (cancelResult.kind === 'cancelled' && cancelResult.cancelledCheckpoint) {
        await updateChatItemInteractiveCardStatus({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId,
          aiChatItemDataId: cancelResult.cancelledCheckpoint.aiChatItemDataId,
          interruptIds: cancelResult.cancelledCheckpoint.pendingInterrupts.map(
            (entry) => entry.interruptId
          ),
          fromStatus: 'pending',
          toStatus: 'cancelled'
        });
      }
    }

    await validateChatRoundDataIds({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId,
      userContent: params.userContent,
      responseChatItemId
    });

    const publishSource = await updateChatPublishSource({ ...params, chatId });

    const preparedChatRound = await prepareChatRound({
      ...params,
      chatId,
      responseChatItemId
    });

    const titleGeneration = (() => {
      if (!preparedChatRound.shouldGenerateTitle) return;

      return syncGeneratedChatTitleFromUserContent({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatId,
        teamId: params.teamId,
        userContent: params.userContent,
        shouldGenerateTitle: preparedChatRound.shouldGenerateTitle,
        fixedTitle: params.fixedTitle,
        locale: params.locale
      });
    })();

    return {
      chatId,
      responseChatItemId,
      generationToken,
      releaseGenerationLease: lease.release,
      publishSource,
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      titleGeneration,
      ...(resolvedCheckpoint.kind === 'resume'
        ? {
            activeCheckpoint: resolvedCheckpoint.checkpoint,
            answeringInterrupt: resolvedCheckpoint.answeringInterrupt
          }
        : {})
    };
  } catch (error) {
    await lease.release();
    throw error;
  }
};
