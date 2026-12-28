import chatErr, { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getErrResponse, getErrText } from '@fastgpt/global/common/error/utils';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { safeAbortController } from './generate';

export const STOP_STREAM_SETTLE_TIMEOUT_MS = 4000;

const STALE_INTERRUPT_STATUS_TEXTS = new Set<string>([
  ChatErrEnum.chatInterruptExpired,
  ChatErrEnum.chatInterruptVersionChanged
]);

const STALE_INTERRUPT_CODES = new Set<number>([
  chatErr[ChatErrEnum.chatInterruptExpired].code,
  chatErr[ChatErrEnum.chatInterruptVersionChanged].code
]);

/** 仅依据服务端结构化错误码与 statusText 判定交互断点过期/版本漂移，禁止文案子串猜测。 */
export const isStaleInterruptSubmitError = (error: unknown): boolean => {
  const errRes = getErrResponse(error);
  if (
    typeof errRes?.statusText === 'string' &&
    STALE_INTERRUPT_STATUS_TEXTS.has(errRes.statusText)
  ) {
    return true;
  }
  return typeof errRes?.code === 'number' && STALE_INTERRUPT_CODES.has(errRes.code);
};

export type InterruptSessionState<TDraftInput = unknown> = {
  epoch: number;
  isCancelling: boolean;
  pendingAttach: boolean;
  pendingDraftSubmit: TDraftInput | undefined;
  /** 单一事实源：当前会话全部提交中交互 ID（统一覆盖直接 sendPrompt 与 /interrupt/submit，受理后等回读解锁）。 */
  submittingIds: Set<string>;
};

export const createInterruptSessionState = <
  TDraftInput = unknown
>(): InterruptSessionState<TDraftInput> => ({
  epoch: 0,
  isCancelling: false,
  pendingAttach: false,
  pendingDraftSubmit: undefined,
  submittingIds: new Set()
});

export const isInterruptSessionStale = <TDraftInput>({
  session,
  epoch,
  isActive = true
}: {
  session: InterruptSessionState<TDraftInput>;
  epoch: number;
  isActive?: boolean;
}): boolean => session.epoch !== epoch || session.isCancelling || !isActive;

/**
 * 停流、终止对话、卸载或切换会话时统一使历史在途提交失效，并清空提交中集合、延迟流挂接与草稿重发缓存，
 * 防止已放弃的交互提交在响应晚到后复活流或重发表单。
 */
export const invalidateInterruptSession = <TDraftInput>(
  session: InterruptSessionState<TDraftInput>,
  opts?: { resetCancelling?: boolean }
): number => {
  session.epoch += 1;
  session.pendingAttach = false;
  session.pendingDraftSubmit = undefined;
  session.submittingIds.clear();
  if (opts?.resetCancelling) {
    session.isCancelling = false;
  }
  return session.epoch;
};

/** 原子消费延迟挂接标记 `pendingAttach`：仅当 `attach()` 真正发起挂接时清空标记，避免失败丢单。 */
export const drainPendingInterruptAttach = <TDraftInput>({
  session,
  canAttach = true,
  attach
}: {
  session: InterruptSessionState<TDraftInput>;
  canAttach?: boolean;
  attach: () => boolean;
}): boolean => {
  if (!session.pendingAttach || !canAttach) return false;
  session.pendingAttach = false;
  if (attach()) {
    return true;
  }
  session.pendingAttach = true;
  return false;
};

/**
 * 恢复流收尾（`onResumeSettled`）兜底排空 `pendingAttach`：
 * 前次 `resumeController` 已释放但 React 尚未提交 `finishResumeAiRecord` / `mergeResumeCompletedChatRecords`，
 * `isChatting` 仍可能陈旧为 `true`，因此仅凭活跃会话与无在途恢复控制器放行并透传 `allowWhenChatting: true`。
 */
export const drainPendingAttachOnResumeSettled = <TDraftInput>({
  session,
  isActiveTarget,
  hasActiveResumeController,
  attach
}: {
  session: InterruptSessionState<TDraftInput>;
  isActiveTarget: boolean;
  hasActiveResumeController: boolean;
  attach: (options: { allowWhenChatting: boolean }) => boolean;
}): boolean =>
  drainPendingInterruptAttach({
    session,
    canAttach: isActiveTarget && !hasActiveResumeController,
    attach: () => attach({ allowWhenChatting: true })
  });

/**
 * 停流与终止对话共用的互斥取消包装器：
 * 串行化并发停止/取消，防止后发起者递增 epoch 导致前者 finally 跳过复位造成死锁，
 * 同时在等待窗口内保持 `session.isCancelling = true` 原子拦截并发交互提交。
 */
export const runExclusiveInterruptCancel = async <TDraftInput>({
  session,
  isSessionActive,
  onCancellingChange,
  onSyncSubmitting,
  run
}: {
  session: InterruptSessionState<TDraftInput>;
  isSessionActive: () => boolean;
  onCancellingChange: (cancelling: boolean) => void;
  onSyncSubmitting?: () => void;
  run: (isStale: () => boolean) => Promise<void>;
}): Promise<boolean> => {
  if (session.isCancelling) return false;
  const epoch = invalidateInterruptSession(session);
  onSyncSubmitting?.();
  session.isCancelling = true;
  onCancellingChange(true);
  const isStale = () => session.epoch !== epoch || !isSessionActive();
  try {
    await run(isStale);
    return true;
  } finally {
    if (session.epoch === epoch) {
      session.isCancelling = false;
      if (isSessionActive()) {
        onCancellingChange(false);
      }
    }
  }
};

type InterruptSubmitRes = {
  streamMode: 'existing' | 'attach';
  acceptedInterruptIds: string[];
};

/**
 * 公共交互提交执行器（单一同步防重入所有者）：
 * - 入口同步校验 `isCancelling` 与 `session.submittingIds` 并原子占位，覆盖直接 `sendPrompt` 与 `/interrupt/submit` 双分支；
 * - 在关键异步边界校验会话 epoch 与取消态；一旦期间停流/终止/卸载/切会话即丢弃晚到结果与草稿回退；
 * - 受理后保持锁定直至流收尾回读解锁；失败或过期/版本冲突时释放并按权威错误码仅回读记录（绝不整场取消）。
 */
export const executeInterruptSubmit = async <TDraftInput, TRes extends InterruptSubmitRes>(args: {
  session: InterruptSessionState<TDraftInput>;
  isSessionActive: () => boolean;
  answerId: string;
  useDirectSendPrompt?: boolean;
  submit: () => Promise<TRes>;
  isStreamActive: () => boolean;
  isRoundPending: () => boolean;
  isChatTest: boolean;
  draftPromptInput: TDraftInput;
  onAccepted: (res: TRes) => void;
  onRefreshRecords: () => Promise<unknown>;
  onAttachStream: () => boolean;
  onSendPrompt: (input: TDraftInput) => Promise<void> | void;
  onError: (error: unknown) => void;
  onSyncSubmitting?: () => void;
}): Promise<void> => {
  const { session, isSessionActive, answerId } = args;
  if (session.isCancelling || session.submittingIds.has(answerId) || !isSessionActive()) return;

  const submitEpoch = session.epoch;
  const isStale = () =>
    isInterruptSessionStale({ session, epoch: submitEpoch, isActive: isSessionActive() });

  session.submittingIds.add(answerId);
  args.onSyncSubmitting?.();

  if (args.useDirectSendPrompt) {
    try {
      await args.onSendPrompt(args.draftPromptInput);
    } finally {
      if (session.epoch === submitEpoch) {
        session.submittingIds.delete(answerId);
        if (isSessionActive()) {
          args.onSyncSubmitting?.();
        }
      }
    }
    return;
  }

  let keepSubmitting = false;

  try {
    if (isStale()) return;
    const res = await args.submit();
    if (isStale()) return;

    if (
      res.acceptedInterruptIds.length > 0 &&
      (res.streamMode !== 'existing' || args.isStreamActive())
    ) {
      keepSubmitting = res.acceptedInterruptIds.includes(answerId);
      args.onAccepted(res);
    } else if (!args.isStreamActive()) {
      await args.onRefreshRecords().catch(() => undefined);
    }

    if (isStale()) return;
    if (res.streamMode === 'attach' && !args.onAttachStream()) {
      session.pendingAttach = true;
    }
  } catch (error) {
    if (isStale()) return;
    if (args.isChatTest && getErrText(error, '').includes(CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR)) {
      if (!args.isRoundPending()) {
        await args.onSendPrompt(args.draftPromptInput);
      } else {
        session.pendingDraftSubmit = args.draftPromptInput;
      }
      return;
    }
    args.onError(error);
    if (isStaleInterruptSubmitError(error)) {
      await args.onRefreshRecords().catch(() => undefined);
    }
  } finally {
    if (session.epoch === submitEpoch && !keepSubmitting) {
      session.submittingIds.delete(answerId);
      if (isSessionActive()) {
        args.onSyncSubmitting?.();
      }
    }
  }
};

type StopTargetSnapshot = {
  controllers: Array<AbortController | undefined>;
  streamPromises: Array<Promise<void> | undefined>;
};

type RequestStopAndAbortClientParams = {
  requestStop: () => Promise<unknown>;
  abortClientRequest: () => void;
  /** 等待当前打开的 SSE 生成或恢复流在服务端落库并释放租约后自然收尾。 */
  waitForStreamSettle?: () => Promise<unknown>;
  settleTimeoutMs?: number;
};

/**
 * 按点击停止瞬间捕获的 controller 与流 Promise 创建隔离收尾器。
 *
 * 切换会话后共享 ref 会被新会话的生成/恢复流覆盖；这里固定本次点击所属的流与 controller，
 * 避免旧会话等待结束或超时后读取最新 ref，误杀切入会话的在途请求。
 */
export const createCapturedStopHandlers = ({
  controllers,
  streamPromises,
  abortController = safeAbortController
}: StopTargetSnapshot & {
  abortController?: (controller: AbortController | undefined, reason: Error) => void;
}) => {
  const capturedControllers = controllers.filter(Boolean);
  const capturedPromises = streamPromises.filter((promise): promise is Promise<void> =>
    Boolean(promise)
  );

  return {
    waitForStreamSettle: () => Promise.all(capturedPromises),
    abortClientRequest: () => {
      const reason = new Error('stop');
      capturedControllers.forEach((controller) => {
        abortController(controller, reason);
      });
    }
  };
};

/**
 * 先确认服务端已写入停止标记，优先等待当前 SSE 流完成落库与租约释放后自然收尾，再执行客户端兜底清理。
 *
 * 服务端确认失败时不能 abort 客户端，否则 v2 工作流不会通过连接断开感知停止，
 * 可能出现界面已经结束但后台仍完整运行的状态；若流在超时窗口内未收尾，则由客户端主动中断兜底恢复。
 */
export const requestStopAndAbortClient = async ({
  requestStop,
  abortClientRequest,
  waitForStreamSettle,
  settleTimeoutMs = STOP_STREAM_SETTLE_TIMEOUT_MS
}: RequestStopAndAbortClientParams) => {
  await requestStop();

  if (waitForStreamSettle) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve(waitForStreamSettle()).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, settleTimeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  abortClientRequest();
};
