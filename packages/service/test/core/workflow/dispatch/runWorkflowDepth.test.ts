import { describe, expect, it, vi } from 'vitest';

const { observeWorkflowRunMock } = vi.hoisted(() => ({
  observeWorkflowRunMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/metrics', () => ({
  observeWorkflowRun: observeWorkflowRunMock,
  observeWorkflowStep: vi.fn()
}));

import { runWorkflow as runWorkflowWithoutContext } from '@fastgpt/service/core/workflow/dispatch';
import {
  createTestRuntimeControl,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from './context/fixtures';
import {
  getWorkflowContext,
  getWorkflowDepth
} from '@fastgpt/service/core/workflow/dispatch/context';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';

describe('runWorkflow depth control', () => {
  it('沿用上层 Context，observer 失败时不可变调用栈深度不受污染且不重新初始化响应 Scope', async () => {
    const nodeResponseSink = createWorkflowEntryNodeResponseSink();
    const derive = vi.spyOn(nodeResponseSink, 'getChildContext');
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({ workflowDispatchDeep: 3 });
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext,
        nodeResponseSink,
        runtimeControl
      },
      async (context) => {
        observeWorkflowRunMock.mockImplementationOnce(() => {
          expect(getWorkflowContext()).toBe(context);
          expect(getWorkflowContext().nodeResponseSink).toBe(nodeResponseSink);
          return Promise.reject(new Error('observer failed'));
        });
        const data = {} as Parameters<typeof runWorkflowWithoutContext>[0];
        await expect(runWorkflowWithoutContext(data)).rejects.toThrow('observer failed');
        expect(derive).not.toHaveBeenCalled();
        expect(getWorkflowDepth(runtimeControl)).toBe(4);
      }
    );
  });

  it('超出 20 层深度上限时返回独立 summary 并显式上报 errorCount/errorText 与 toolResponse.error', async () => {
    const entry = createWorkflowEntryNodeResponseSink();
    entry.workflowRuntimeSummary.llmInputTokens = 99;
    const summary = createWorkflowRuntimeSummary();
    const nodeResponseSink = entry.getChildContext({ workflowRuntimeSummary: summary });
    const fileContext = await createTestWorkflowFileContext();
    const runtimeControl = createTestRuntimeControl({ workflowDispatchDeep: 20 });
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext,
        nodeResponseSink,
        runtimeControl
      },
      async () => {
        const data = {} as Parameters<typeof runWorkflowWithoutContext>[0];
        const result = await runWorkflowWithoutContext(data);
        expect(result.workflowRuntimeSummary).toBe(summary);
        expect(result.workflowRuntimeSummary.llmInputTokens).toBe(0);
        expect(result.workflowRuntimeSummary.errorCount).toBe(1);
        expect(result.workflowRuntimeSummary.errorText).toBe(
          'Workflow maximum nesting depth (20) exceeded'
        );
        expect(result.toolResponse).toEqual({
          error: 'Workflow maximum nesting depth (20) exceeded'
        });
        expect(entry.workflowRuntimeSummary.llmInputTokens).toBe(99);
        expect(getWorkflowDepth(runtimeControl)).toBe(21);
      }
    );
  });
});
