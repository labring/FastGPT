import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getErrResponse, getErrText } from '@fastgpt/global/common/error/utils';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { safeAbortController } from './generate';

export const STOP_STREAM_SETTLE_TIMEOUT_MS = 4000;

const isVersionChangedInterruptError = (error: unknown): boolean => {
  const errRes = getErrResponse(error);
  if (errRes?.statusText === ChatErrEnum.chatInterruptVersionChanged) return true;
  const errText = String(getErrText(error, ''));
  return (
    errText.includes(ChatErrEnum.chatInterruptVersionChanged) ||
    errText.includes('chat:interactive.error.version_changed') ||
    errText.includes('Workflow version has changed')
  );
};

const isStaleInterruptSubmitError = (error: unknown): boolean => {
  if (isVersionChangedInterruptError(error)) return true;
  const errRes = getErrResponse(error);
  if (errRes?.statusText === ChatErrEnum.chatInterruptExpired) return true;
  const errText = String(getErrText(error, ''));
  return (
    errText.includes(ChatErrEnum.chatInterruptExpired) ||
    errText.includes('chat:interactive.error.expired') ||
    errText.includes('Interactive prompt has expired')
  );
};

export type InterruptSessionState<TDraftInput = unknown> = {
  epoch: number;
  isCancelling: boolean;
  pendingAttach: boolean;
  pendingDraftSubmit: TDraftInput | undefined;
  inFlightSubmitIds: Set<string>;
};

export const createInterruptSessionState = <
  TDraftInput = unknown
>(): InterruptSessionState<TDraftInput> => ({
  epoch: 0,
  isCancelling: false,
  pendingAttach: false,
  pendingDraftSubmit: undefined,
  inFlightSubmitIds: new Set()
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
 * 停流、终止对话、卸载或切换会话时统一使历史在途提交失效，并清空延迟流挂接与草稿重发缓存，
 * 防止已放弃的交互提交在响应晚到后复活流或重发表单。
 */
export const invalidateInterruptSession = <TDraftInput>(
  session: InterruptSessionState<TDraftInput>,
  opts?: { resetCancelling?: boolean }
): number => {
  session.epoch += 1;
  session.pendingAttach = false;
  session.pendingDraftSubmit = undefined;
  session.inFlightSubmitIds.clear();
  if (opts?.resetCancelling) {
    session.isCancelling = false;
  }
  return session.epoch;
};

/**
 * 停流与终止对话共用的互斥取消包装器：
 * 串行化并发停止/取消，防止后发起者递增 epoch 导致前者 finally 跳过复位造成死锁，
 * 同时在等待窗口内保持 `session.isCancelling = true` 原子拦截并发交互提交。
 */
export const runExclusiveInterruptCancel = async <TDraftInput>({
  session,
  isSessionActive,
  onCancellingChange,
  run
}: {
  session: InterruptSessionState<TDraftInput>;
  isSessionActive: () => boolean;
  onCancellingChange: (cancelling: boolean) => void;
  run: (isStale: () => boolean) => Promise<void>;
}): Promise<boolean> => {
  if (session.isCancelling) return false;
  const epoch = invalidateInterruptSession(session);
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

/** 在关键异步边界校验会话 epoch 与取消态；一旦期间停流/终止/卸载/切会话即丢弃晚到结果与草稿回退。 */
export const executeInterruptSubmit = async <TDraftInput, TRes extends InterruptSubmitRes>(args: {
  session: InterruptSessionState<TDraftInput>;
  isSessionActive: () => boolean;
  answerId: string;
  submit: () => Promise<TRes>;
  isStreamActive: () => boolean;
  isRoundPending: () => boolean;
  isChatTest: boolean;
  draftPromptInput: TDraftInput;
  onAccepted: (res: TRes) => void;
  onRefreshRecords: () => Promise<unknown>;
  onExpireVersionChanged?: () => Promise<unknown>;
  onAttachStream: () => boolean;
  onSendPrompt: (input: TDraftInput) => void;
  onError: (error: unknown) => void;
  onClearSubmitting: () => void;
}): Promise<void> => {
  const { session, isSessionActive, answerId } = args;
  const submitEpoch = session.epoch;
  const isStale = () =>
    isInterruptSessionStale({ session, epoch: submitEpoch, isActive: isSessionActive() });
  if (session.inFlightSubmitIds.has(answerId)) return;
  session.inFlightSubmitIds.add(answerId);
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
        args.onSendPrompt(args.draftPromptInput);
      } else {
        session.pendingDraftSubmit = args.draftPromptInput;
      }
      return;
    }
    args.onError(error);
    if (isStaleInterruptSubmitError(error)) {
      if (isVersionChangedInterruptError(error) && args.onExpireVersionChanged) {
        await args.onExpireVersionChanged().catch(() => undefined);
      } else {
        await args.onRefreshRecords().catch(() => undefined);
      }
    }
  } finally {
    session.inFlightSubmitIds.delete(answerId);
    if (!keepSubmitting && isSessionActive()) {
      args.onClearSubmitting();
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
