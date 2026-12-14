import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  onWorkflowEnd,
  onWorkflowNodeEnd,
  onWorkflowNodeStart,
  onWorkflowStart
} from '@fastgpt/service/common/langfuse/workflow';

const mocks = vi.hoisted(() => ({
  enabled: true,
  prepareSpan: vi.fn(),
  setAttributes: vi.fn(),
  setTraceAttributes: vi.fn()
}));
vi.mock('@fastgpt/service/common/langfuse/index', () => ({
  isLangfuseEnabled: () => mocks.enabled,
  prepareLangfuseSpan: mocks.prepareSpan,
  setActiveLangfuseAttributes: mocks.setAttributes,
  setActiveLangfuseTraceAttributes: mocks.setTraceAttributes
}));

describe('Langfuse workflow lifecycle callbacks', () => {
  const lifecycle = { isRootRuntime: true, mode: 'chat' };
  const traceProps = {
    ...lifecycle,
    sessionId: 'session',
    userId: 'user',
    appId: 'app',
    appName: 'Assistant',
    input: 'hello'
  };
  beforeEach(() => {
    mocks.enabled = true;
    vi.clearAllMocks();
  });

  it.each([
    { isRootRuntime: true, mode: 'debug', configured: true },
    { isRootRuntime: true, mode: 'chat', configured: false }
  ])('skips debug and unconfigured runs: %j', ({ configured, ...props }) => {
    mocks.enabled = configured;
    onWorkflowStart({ ...traceProps, ...props });
    onWorkflowNodeStart({ ...props, appId: 'app', nodeId: 'node', nodeName: 'Chat' });
    onWorkflowNodeEnd({
      ...props,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: 'hello',
      output: 'world'
    });
    onWorkflowEnd({ ...props, output: [{ text: { content: 'world' } }] });
    expect(mocks.prepareSpan).toHaveBeenNthCalledWith(1, undefined, { kind: 'trace' });
    expect(mocks.prepareSpan).toHaveBeenNthCalledWith(2, undefined, { kind: 'observation' });
    expect(mocks.setAttributes).not.toHaveBeenCalled();
    expect(mocks.setTraceAttributes).not.toHaveBeenCalled();
  });

  it('returns root and node attributes at span creation time', () => {
    onWorkflowStart(traceProps);
    onWorkflowNodeStart({ ...lifecycle, appId: 'app', nodeId: 'node', nodeName: 'Chat' });
    expect(mocks.prepareSpan).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        'langfuse.trace.name': 'Assistant',
        'langfuse.observation.metadata.app_id': 'app'
      }),
      { kind: 'trace', run: { id: undefined, resume: false } }
    );
    expect(mocks.prepareSpan).toHaveBeenNthCalledWith(
      2,
      {
        'langfuse.observation.metadata.app_id': 'app',
        'langfuse.observation.metadata.nodeId': 'node',
        'langfuse.observation.metadata.nodeName': 'Chat'
      },
      { kind: 'observation' }
    );
  });

  it('records a nested test workflow and its failed node without replacing the root', () => {
    const child = { isRootRuntime: false, mode: 'test' };
    onWorkflowStart({ ...traceProps, ...child, appName: '子流程' });
    onWorkflowNodeStart({ ...child, appId: 'app', nodeId: 'node', nodeName: '校验' });
    onWorkflowNodeEnd({
      ...child,
      nodeType: FlowNodeTypeEnum.code,
      input: { token: 'private' },
      output: {},
      failed: true,
      responseId: 'execution-1'
    });
    onWorkflowEnd({ ...child, output: [], toolResponse: { result: false } });
    expect(mocks.prepareSpan).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        'langfuse.observation.metadata.appName': '子流程',
        'langfuse.observation.type': 'chain'
      }),
      { kind: 'observation' }
    );
    expect(mocks.setAttributes).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        'langfuse.observation.level': 'ERROR',
        'langfuse.observation.metadata.responseId': 'execution-1',
        'langfuse.observation.input': '{}'
      })
    );
    expect(mocks.setAttributes).toHaveBeenLastCalledWith({
      'langfuse.observation.output': '{"result":false}'
    });
    expect(mocks.setTraceAttributes).not.toHaveBeenCalled();
  });

  it('reports the actual task input and persisted iteration id on a parallel subtree', () => {
    onWorkflowStart({
      ...traceProps,
      isRootRuntime: false,
      iterationName: '并行任务 2 · 重试 1',
      responseId: 'task-2',
      input: { state: 'completed', headerSecret: { Bearer: 'private' } }
    });
    expect(mocks.prepareSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        'langfuse.observation.metadata.responseId': 'task-2',
        'langfuse.observation.metadata.nodeName': '并行任务 2 · 重试 1',
        'langfuse.observation.input': '{"state":"completed"}'
      }),
      { kind: 'observation' }
    );
  });

  it('records workflow output as an AI value item array including reasoning', () => {
    onWorkflowEnd({
      ...lifecycle,
      output: [{ reasoning: { content: 'private' } }, { text: { content: 'world' } }]
    });
    expect(mocks.setTraceAttributes).toHaveBeenCalledWith({
      'langfuse.observation.output':
        '[{"reasoning":{"content":"private"}},{"text":{"content":"world"}}]',
      'langfuse.trace.output': '[{"reasoning":{"content":"private"}},{"text":{"content":"world"}}]'
    });
    expect(mocks.setAttributes).not.toHaveBeenCalled();
  });

  it('records filtered node data and generation usage including zero tokens', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: { text: 'hello', history: ['private'] },
      output: { answer: 'world', reasoning: 'private' },
      response: { model: 'gpt-4', inputTokens: 0, outputTokens: 10 }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode,
      'langfuse.observation.input': '{"text":"hello"}',
      'langfuse.observation.output': '{"answer":"world"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'gpt-4',
      'langfuse.observation.usage_details': '{"input":0,"output":10}'
    });
  });

  it('keeps generation reasoning text in the observation output', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: { userChatInput: 'hello' },
      output: { answerText: 'world', reasoningText: 'think', history: ['private'] },
      response: { model: 'gpt-4' }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode,
      'langfuse.observation.input': '{"userChatInput":"hello"}',
      'langfuse.observation.output': '{"answerText":"world","reasoningText":"think"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'gpt-4'
    });
  });

  it('keeps reasoning text only on generation outputs', () => {
    // generation input still follows the default filter
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: { userChatInput: 'hello', reasoningText: 'input-think' },
      output: { answerText: 'world' },
      response: { model: 'gpt-4' }
    });
    expect(mocks.setAttributes).toHaveBeenLastCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode,
      'langfuse.observation.input': '{"userChatInput":"hello"}',
      'langfuse.observation.output': '{"answerText":"world"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'gpt-4'
    });

    // non-LLM node output is filtered, including nested fields such as rawResponse
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.code,
      input: {},
      output: { answer: 'world', rawResponse: { reasoningText: 'leak' } }
    });
    expect(mocks.setAttributes).toHaveBeenLastCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.code,
      'langfuse.observation.input': '{}',
      'langfuse.observation.output': '{"answer":"world","rawResponse":{}}'
    });

    // LLM node without a model is not a generation, so its output keeps the default filter
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: { userChatInput: 'hello' },
      output: { answerText: 'world', reasoningText: 'think' }
    });
    expect(mocks.setAttributes).toHaveBeenLastCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode,
      'langfuse.observation.input': '{"userChatInput":"hello"}',
      'langfuse.observation.output': '{"answerText":"world"}'
    });
  });

  it('handles absent spans, unsupported values and absent model usage', () => {
    const props = {
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.chatNode,
      input: Symbol(),
      output: Symbol()
    };
    onWorkflowNodeEnd(props);
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode
    });

    onWorkflowNodeEnd({ ...props, output: undefined, response: { model: 'gpt-4' } });
    expect(mocks.setAttributes).toHaveBeenLastCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.chatNode,
      'langfuse.observation.output': '{}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'gpt-4'
    });
  });

  it('marks agent nodes as generations using input model and summary usage', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.agent,
      input: { model: 'agent-model', userChatInput: 'hello' },
      output: { answerText: 'world' },
      usage: { inputTokens: 100, outputTokens: 200 }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.agent,
      'langfuse.observation.input': '{"model":"agent-model","userChatInput":"hello"}',
      'langfuse.observation.output': '{"answerText":"world"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'agent-model',
      'langfuse.observation.usage_details': '{"input":100,"output":200}'
    });
  });

  it('prefers node response model and tokens over fallbacks', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.agent,
      input: { model: 'input-model' },
      output: { answerText: 'world' },
      response: { model: 'response-model', inputTokens: 1, outputTokens: 2 },
      usage: { inputTokens: 100, outputTokens: 200 }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.agent,
      'langfuse.observation.input': '{"model":"input-model"}',
      'langfuse.observation.output': '{"answerText":"world"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'response-model',
      'langfuse.observation.usage_details': '{"input":1,"output":2}'
    });
  });

  it('omits usage details when fallback usage is zero', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.agent,
      input: { model: 'agent-model' },
      output: { answerText: 'world' },
      usage: { inputTokens: 0, outputTokens: 0 }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.agent,
      'langfuse.observation.input': '{"model":"agent-model"}',
      'langfuse.observation.output': '{"answerText":"world"}',
      'langfuse.observation.type': 'generation',
      'langfuse.observation.model.name': 'agent-model'
    });
  });

  it('does not mark non-LLM nodes as generations', () => {
    onWorkflowNodeEnd({
      ...lifecycle,
      nodeType: FlowNodeTypeEnum.httpRequest468,
      input: {},
      output: {},
      response: { model: 'gpt-4' }
    });
    expect(mocks.setAttributes).toHaveBeenCalledWith({
      'langfuse.observation.metadata.nodeType': FlowNodeTypeEnum.httpRequest468,
      'langfuse.observation.input': '{}',
      'langfuse.observation.output': '{}'
    });
  });
});
