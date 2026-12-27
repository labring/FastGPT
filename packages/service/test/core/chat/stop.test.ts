import { getEventListeners } from 'node:events';
import { describe, test, expect, beforeEach, afterEach, it, vi } from 'vitest';
import { WorkflowStopSignalCache } from '@fastgpt/dal/redis/caches/workflowStopSignal';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  WORKFLOW_SHUTDOWN_STOP_REASON,
  getWorkflowShutdownSignal,
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop
} from '@fastgpt/service/common/system/abort';
import {
  createChatStopController,
  setAgentRuntimeStop,
  delAgentRuntimeStopSign,
  shouldWorkflowStop,
  getRuntimeStatusKey
} from '@fastgpt/service/core/chat/stop';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

describe('createChatStopController', () => {
  const params = { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'chat-1' };
  const controllers: Awaited<ReturnType<typeof createChatStopController>>[] = [];

  beforeEach(() => {
    resetWorkflowShutdownStop();
    vi.useFakeTimers();
    vi.spyOn(WorkflowStopSignalCache.prototype, 'isStopping').mockResolvedValue(false);
    vi.spyOn(WorkflowStopSignalCache.prototype, 'clear').mockResolvedValue(undefined);
  });
  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.cleanup();
    resetWorkflowShutdownStop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('preserves a stop requested during preparation without clearing it on startup', async () => {
    const read = vi.mocked(WorkflowStopSignalCache.prototype.isStopping).mockResolvedValue(true);
    const controller = await createChatStopController(params);
    controllers.push(controller);

    expect(controller.checkIsStopping()).toBe(true);
    expect(WorkflowStopSignalCache.prototype.clear).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serializes slow reads and latches stop until cleanup', async () => {
    const pending = Promise.withResolvers<boolean>();
    const read = vi
      .mocked(WorkflowStopSignalCache.prototype.isStopping)
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(true);
    const controller = await createChatStopController(params);
    controllers.push(controller);

    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(controller.checkIsStopping()).toBe(false);
    pending.resolve(false);
    await pending.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.checkIsStopping()).toBe(true);

    read.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(controller.checkIsStopping()).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up once and ignores a read that finishes after disposal', async () => {
    const pending = Promise.withResolvers<boolean>();
    const read = vi
      .mocked(WorkflowStopSignalCache.prototype.isStopping)
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(() => pending.promise);
    const controller = await createChatStopController(params);
    controllers.push(controller);
    await vi.advanceTimersByTimeAsync(100);

    await Promise.all([controller.cleanup(), controller.cleanup()]);
    pending.resolve(true);
    await pending.promise;
    await vi.advanceTimersByTimeAsync(500);

    expect(controller.checkIsStopping()).toBe(false);
    expect(WorkflowStopSignalCache.prototype.clear).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts stopSignal immediately in the same process when setAgentRuntimeStop is called', async () => {
    vi.spyOn(WorkflowStopSignalCache.prototype, 'set').mockResolvedValue(undefined);
    const controller = await createChatStopController(params);
    controllers.push(controller);

    expect(controller.checkIsStopping()).toBe(false);
    expect(controller.stopSignal.aborted).toBe(false);

    const abortListener = vi.fn();
    controller.stopSignal.addEventListener('abort', abortListener);

    await setAgentRuntimeStop(params);

    expect(controller.checkIsStopping()).toBe(true);
    expect(controller.stopSignal.aborted).toBe(true);
    expect(abortListener).toHaveBeenCalledTimes(1);
  });

  it('aborts stopSignal immediately with shutdown reason without writing Redis stop mark', async () => {
    const setSpy = vi.spyOn(WorkflowStopSignalCache.prototype, 'set').mockResolvedValue(undefined);
    const controller = await createChatStopController(params);
    controllers.push(controller);

    const abortListener = vi.fn();
    controller.stopSignal.addEventListener('abort', abortListener);

    triggerWorkflowShutdownStop();

    expect(controller.checkIsStopping()).toBe(true);
    expect(controller.stopSignal.aborted).toBe(true);
    expect(controller.stopSignal.reason).toBe(WORKFLOW_SHUTDOWN_STOP_REASON);
    expect(abortListener).toHaveBeenCalledTimes(1);
    expect(setSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(getWorkflowShutdownSignal(), 'abort')).toHaveLength(0);
  });

  it('immediately aborts with shutdown reason when shutdown signal is already aborted before or during init', async () => {
    const setSpy = vi.spyOn(WorkflowStopSignalCache.prototype, 'set').mockResolvedValue(undefined);

    // 初始化前已触发 shutdown 信号
    triggerWorkflowShutdownStop();
    const alreadyShuttingDown = await createChatStopController(params);
    controllers.push(alreadyShuttingDown);
    expect(alreadyShuttingDown.checkIsStopping()).toBe(true);
    expect(alreadyShuttingDown.stopSignal.aborted).toBe(true);
    expect(alreadyShuttingDown.stopSignal.reason).toBe('shutdown');
    expect(vi.getTimerCount()).toBe(0);
    expect(setSpy).not.toHaveBeenCalled();

    // 初始化异步查询期间触发 shutdown 信号
    resetWorkflowShutdownStop();
    const pendingRead = Promise.withResolvers<boolean>();
    vi.mocked(WorkflowStopSignalCache.prototype.isStopping).mockImplementationOnce(
      () => pendingRead.promise
    );
    const initPromise = createChatStopController({
      ...params,
      chatId: 'chat-init-race'
    });
    triggerWorkflowShutdownStop();
    pendingRead.resolve(false);

    const racedController = await initPromise;
    controllers.push(racedController);
    expect(racedController.checkIsStopping()).toBe(true);
    expect(racedController.stopSignal.aborted).toBe(true);
    expect(racedController.stopSignal.reason).toBe('shutdown');
    expect(vi.getTimerCount()).toBe(0);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('removes shutdown signal listeners on dispose and cleanup without leaking', async () => {
    const shutdownSignal = getWorkflowShutdownSignal();
    expect(getEventListeners(shutdownSignal, 'abort')).toHaveLength(0);

    const disposedController = await createChatStopController({
      ...params,
      chatId: 'chat-dispose'
    });
    const cleanedController = await createChatStopController({ ...params, chatId: 'chat-cleanup' });
    expect(getEventListeners(shutdownSignal, 'abort')).toHaveLength(2);

    disposedController.dispose();
    expect(getEventListeners(shutdownSignal, 'abort')).toHaveLength(1);

    await cleanedController.cleanup();
    expect(getEventListeners(shutdownSignal, 'abort')).toHaveLength(0);

    // 释放后再触发本地停机信号，不应再改写已释放 controller 的状态。
    triggerWorkflowShutdownStop();
    expect(disposedController.checkIsStopping()).toBe(false);
    expect(disposedController.stopSignal.aborted).toBe(false);
    expect(cleanedController.checkIsStopping()).toBe(false);
    expect(cleanedController.stopSignal.aborted).toBe(false);
  });

  it('isolates in-process localStopEmitter events by runId without detaching listeners for other runs', async () => {
    vi.spyOn(WorkflowStopSignalCache.prototype, 'set').mockResolvedValue(undefined);
    const controllerRun1 = await createChatStopController({ ...params, runId: 'run-1' });
    const controllerRun2 = await createChatStopController({ ...params, runId: 'run-2' });
    controllers.push(controllerRun1, controllerRun2);

    // 针对 run-1 的停止请求不得中止或摘除 run-2 的监听器
    await setAgentRuntimeStop({ ...params, runId: 'run-1' });
    expect(controllerRun1.checkIsStopping()).toBe(true);
    expect(controllerRun2.checkIsStopping()).toBe(false);

    // 随后针对 run-2 的停止请求依然能够立即命中 run-2
    await setAgentRuntimeStop({ ...params, runId: 'run-2' });
    expect(controllerRun2.checkIsStopping()).toBe(true);
  });
});

describe('Workflow Status Redis Functions', () => {
  const testAppId = 'test_app_123';
  const testChatId = 'test_chat_456';
  const statusParams = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: testAppId,
    chatId: testChatId
  };

  beforeEach(async () => {
    // 清理测试数据
    await delAgentRuntimeStopSign(statusParams);
  });

  test('should include source type in runtime status key', () => {
    expect(getRuntimeStatusKey(statusParams)).toBe(
      `agent_runtime_stopping:${ChatSourceTypeEnum.app}:${testAppId}:${testChatId}`
    );

    expect(
      getRuntimeStatusKey({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: testAppId,
        chatId: testChatId
      })
    ).toBe(`agent_runtime_stopping:${ChatSourceTypeEnum.skillEdit}:${testAppId}:${testChatId}`);
  });

  test('should set stopping sign', async () => {
    await setAgentRuntimeStop(statusParams);
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(true);
  });

  test('should return false for non-existent status', async () => {
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(false);
  });

  test('should detect stopping status', async () => {
    await setAgentRuntimeStop(statusParams);
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(true);
  });

  test('should return false after deleting stop sign', async () => {
    await setAgentRuntimeStop(statusParams);
    await delAgentRuntimeStopSign(statusParams);
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(false);
  });

  test('should delete workflow stop sign', async () => {
    await setAgentRuntimeStop(statusParams);
    await delAgentRuntimeStopSign(statusParams);
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(false);
  });

  test('should handle concurrent stop sign operations', async () => {
    // 并发设置停止标志
    await Promise.all([setAgentRuntimeStop(statusParams), setAgentRuntimeStop(statusParams)]);

    // 停止标志应该存在
    const shouldStop = await shouldWorkflowStop(statusParams);
    expect(shouldStop).toBe(true);
  });

  test('prevents stale run cleanup from deleting a newer run stop signal in Redis', async () => {
    const run1Params = { ...statusParams, runId: 'run-old-1' };
    const run2Params = { ...statusParams, runId: 'run-new-2' };

    await setAgentRuntimeStop(run2Params);
    expect(await shouldWorkflowStop(run1Params)).toBe(false);
    expect(await shouldWorkflowStop(run2Params)).toBe(true);

    // 旧代次清理绝不能误删新一轮 run-new-2 的停止信号
    await delAgentRuntimeStopSign(run1Params);
    expect(await shouldWorkflowStop(run2Params)).toBe(true);

    // 新一轮自身清理可精确删除
    await delAgentRuntimeStopSign(run2Params);
    expect(await shouldWorkflowStop(run2Params)).toBe(false);
  });
});

describe('getErrText upgraded logic', () => {
  test('should prioritize system_error_text', () => {
    const errorObj = {
      system_error_text: '虚拟机环境缺失，请先配置虚拟机',
      errorText: 'Some other error',
      message: 'Unused message'
    };
    expect(getErrText(errorObj)).toBe('虚拟机环境缺失，请先配置虚拟机');
  });

  test('should fallback to errorText', () => {
    const errorObj = {
      errorText: 'Sandbox startup error',
      message: 'Unused message'
    };
    expect(getErrText(errorObj)).toBe('Sandbox startup error');
  });

  test('should fallback to message', () => {
    const errorObj = {
      message: 'Standard exception message'
    };
    expect(getErrText(errorObj)).toBe('Standard exception message');
  });

  test('should fallback to getErrText with raw object', () => {
    const errorObj = {
      status: 500
    };
    expect(getErrText(errorObj)).toBe('');
  });

  test('should handle plain string', () => {
    expect(getErrText('Plain string error')).toBe('Plain string error');
  });

  test('should recursively resolve nested error object', () => {
    const errorObj = {
      error: {
        system_error_text: 'Nested VM initialization failed'
      }
    };
    expect(getErrText(errorObj)).toBe('Nested VM initialization failed');
  });
});
