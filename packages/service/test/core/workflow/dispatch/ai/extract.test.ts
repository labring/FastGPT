import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createLLMResponseMock, getLLMModelMock, formatModelChars2PointsMock } = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn(),
  getLLMModelMock: vi.fn(),
  formatModelChars2PointsMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

const resolveExtractMockModel = (...args: unknown[]) => {
  const model = getLLMModelMock(...args);
  return {
    ...model,
    modelId: '68ad85a7463006c963799a65',
    config: model.config ?? model
  };
};

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getModelData: resolveExtractMockModel,
    getLLMModelData: resolveExtractMockModel
  }),
  getTeamModelHandle: async () => ({
    getModelData: resolveExtractMockModel,
    getLLMModelData: resolveExtractMockModel
  })
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: formatModelChars2PointsMock
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
}));

import { dispatchContentExtract as dispatchContentExtractWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/extract';
import { createTestWorkflowDispatch } from '../context/fixtures';
const dispatchContentExtract = createTestWorkflowDispatch(dispatchContentExtractWithoutContext);

const createProps = () =>
  ({
    runningAppInfo: {
      id: 'app_1'
    },
    node: {
      nodeId: 'extract_node',
      name: '内容提取',
      flowNodeType: FlowNodeTypeEnum.contentExtract
    },
    histories: [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: '历史问题'
            }
          }
        ]
      }
    ],
    externalProvider: {},
    runningUserInfo: {
      teamId: 'team_1'
    },
    nodeSummary: createNodeSummary(),
    usagePush: vi.fn(),
    params: {
      content: '张三来自杭州',
      history: 6,
      model: expect.objectContaining({ model: 'deepseek-r1' }),
      description: '提取姓名',
      extractKeys: [
        {
          key: 'name',
          desc: '姓名',
          required: true
        }
      ]
    }
  }) as any;

const createAfterSaleProps = () =>
  ({
    ...createProps(),
    params: {
      ...createProps().params,
      content: '客户李四反馈商品包装破损，但没有提供订单号和联系电话。他希望平台尽快处理。',
      description: '从售后反馈中提取客户、订单、商品和问题信息',
      extractKeys: [
        {
          key: 'customerName',
          desc: '客户姓名',
          required: true
        },
        {
          key: 'orderNo',
          desc: '订单号',
          required: true
        },
        {
          key: 'productName',
          desc: '商品名称',
          required: true
        },
        {
          key: 'issue',
          desc: '客户反馈的问题',
          required: true
        }
      ]
    }
  }) as any;

const mockLLMResponse = (answerText: string) => ({
  requestId: 'request_1',
  finish_reason: 'stop',
  answerText,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    usedUserOpenAIKey: false
  }
});

describe('dispatchContentExtract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    formatModelChars2PointsMock.mockReturnValue({
      totalPoints: 1,
      modelName: 'DeepSeek R1'
    });
  });

  it.each([
    { answer: '{"status":"open","extra":"ignored"}', expected: 'open' },
    { answer: '{}', expected: 'closed' }
  ])(
    'uses persisted extraction descriptions, newline enums and defaults: $answer',
    async ({ answer, expected }) => {
      getLLMModelMock.mockReturnValue({ model: 'gpt-4o', name: 'GPT-4o', maxContext: 128000 });
      createLLMResponseMock.mockResolvedValue(mockLLMResponse(answer));
      const props = createProps();
      props.params.extractKeys = JSON.parse(
        JSON.stringify([
          {
            key: 'status',
            desc: 'Current status',
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            defaultValue: 'closed',
            enum: 'open\n\nclosed'
          }
        ])
      );
      const before = structuredClone(props.params.extractKeys);
      const result = await dispatchContentExtract(props);

      expect(result.data).toMatchObject({ success: true, status: expected });
      expect(result.data).not.toHaveProperty('extra');
      expect(createLLMResponseMock.mock.calls[0][0].body.messages[0].content).toContain(
        JSON.stringify({
          status: { type: 'string', description: 'Current status', enum: ['open', 'closed'] }
        })
      );
      expect(props.params.extractKeys).toEqual(before);
    }
  );

  it('uses plain JSON extraction even when the model supports tool choice', async () => {
    getLLMModelMock.mockReturnValue({
      model: 'deepseek-r1',
      name: 'DeepSeek R1',
      maxContext: 128000,
      reasoning: true,
      toolChoice: true
    });
    createLLMResponseMock.mockResolvedValue(mockLLMResponse('{"name":"张三"}'));

    const props = createProps();
    const result = await dispatchContentExtract(props);
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      inputTokens: 10,
      outputTokens: 5
    });
    expect(props.nodeSummary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });

    expect(createLLMResponseMock.mock.calls[0][0].body).toMatchObject({
      model: expect.objectContaining({ model: 'deepseek-r1' }),
      stream: true
    });
    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('tools');
    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('tool_choice');
    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('toolCallMode');
    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('reasoning_effort');
    expect(result.data).toMatchObject({
      success: true,
      name: '张三'
    });
  });

  it('does not set reasoning effort in completion extraction', async () => {
    getLLMModelMock.mockReturnValue({
      model: 'deepseek-r1',
      name: 'DeepSeek R1',
      maxContext: 128000,
      reasoning: true,
      toolChoice: false
    });
    createLLMResponseMock.mockResolvedValue(mockLLMResponse('{"name":"张三"}'));

    await dispatchContentExtract(createProps());

    expect(createLLMResponseMock.mock.calls[0][0].body).toMatchObject({
      model: expect.objectContaining({ model: 'deepseek-r1' })
    });
    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('reasoning_effort');
  });

  it('does not set reasoning effort for non-reasoning extraction models', async () => {
    getLLMModelMock.mockReturnValue({
      model: 'gpt-4o',
      name: 'GPT-4o',
      maxContext: 128000,
      reasoning: false,
      toolChoice: false
    });
    createLLMResponseMock.mockResolvedValue(mockLLMResponse('{"name":"张三"}'));

    await dispatchContentExtract(createProps());

    expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('reasoning_effort');
  });

  it('keeps the existing plain JSON slicing behavior', async () => {
    getLLMModelMock.mockReturnValue({
      model: 'gpt-4o',
      name: 'GPT-4o',
      maxContext: 128000,
      reasoning: false,
      toolChoice: false
    });
    createLLMResponseMock.mockResolvedValue(mockLLMResponse('提取结果：{"name":"张三"}'));

    const result = await dispatchContentExtract(createProps());

    expect(result.data).toMatchObject({
      success: true,
      name: '张三'
    });
  });

  it.each([
    { label: 'Chinese plain text', answer: '没有可提取的信息' },
    { label: 'English plain text', answer: 'Very sorry, no matching fields found.' },
    { label: 'whitespace only', answer: '   \n  ' }
  ])(
    'logs missing JSON without SyntaxError and returns default required fields for $label',
    async ({ answer }) => {
      const warnSpy = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.AI), 'warn');
      try {
        getLLMModelMock.mockReturnValue({
          model: 'gpt-4o',
          name: 'GPT-4o',
          maxContext: 128000,
          reasoning: false,
          toolChoice: false
        });
        createLLMResponseMock.mockResolvedValue(mockLLMResponse(answer));

        const result = await dispatchContentExtract(createProps());

        expect(result.data).toMatchObject({
          success: true,
          name: ''
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          'Content extract result has no JSON content',
          expect.objectContaining({
            requestId: 'request_1',
            model: 'gpt-4o',
            finishReason: 'stop',
            answerLength: answer.length
          })
        );
      } finally {
        warnSpy.mockRestore();
      }
    }
  );

  it.each([
    { label: 'malformed JSON', answer: '{"name": }' },
    { label: 'truncated fenced JSON', answer: '```json\n{"name":"张' }
  ])(
    'logs parse failure when response contains broken or truncated JSON ($label)',
    async ({ answer }) => {
      const warnSpy = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.AI), 'warn');
      try {
        getLLMModelMock.mockReturnValue({
          model: 'gpt-4o',
          name: 'GPT-4o',
          maxContext: 128000,
          reasoning: false,
          toolChoice: false
        });
        createLLMResponseMock.mockResolvedValue(mockLLMResponse(answer));

        const result = await dispatchContentExtract(createProps());

        expect(result.data).toMatchObject({
          success: true,
          name: ''
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to parse extract result',
          expect.objectContaining({
            requestId: 'request_1',
            model: 'gpt-4o',
            finishReason: 'stop',
            answerLength: answer.length,
            error: expect.any(SyntaxError)
          })
        );
      } finally {
        warnSpy.mockRestore();
      }
    }
  );

  it('warns non-object result when response is a JSON array', async () => {
    const warnSpy = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.AI), 'warn');
    try {
      getLLMModelMock.mockReturnValue({
        model: 'gpt-4o',
        name: 'GPT-4o',
        maxContext: 128000,
        reasoning: false,
        toolChoice: false
      });
      createLLMResponseMock.mockResolvedValue(mockLLMResponse('[1, 2]'));

      const result = await dispatchContentExtract(createProps());

      expect(result.data).toMatchObject({
        success: true,
        name: ''
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Content extract result is not an object',
        expect.objectContaining({
          requestId: 'request_1',
          model: 'gpt-4o',
          resultType: 'array'
        })
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('ignores scalar JSON responses and keeps the workflow running', async () => {
    const warnSpy = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.AI), 'warn');
    try {
      getLLMModelMock.mockReturnValue({
        model: 'gpt-4o',
        name: 'GPT-4o',
        maxContext: 128000,
        reasoning: false,
        toolChoice: false
      });
      createLLMResponseMock.mockResolvedValue(mockLLMResponse('1'));

      const result = await dispatchContentExtract(createProps());

      expect(result.data).toMatchObject({
        success: true,
        name: ''
      });
      expect(result.error).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalledWith('Failed to parse extract result', expect.anything());
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('extracts multiple fields and removes fields outside the schema', async () => {
    getLLMModelMock.mockReturnValue({
      model: 'gpt-4o',
      name: 'GPT-4o',
      maxContext: 128000,
      reasoning: false,
      toolChoice: false
    });
    createLLMResponseMock.mockResolvedValue(
      mockLLMResponse(
        JSON.stringify({
          customerName: '李四',
          orderNo: '',
          productName: '',
          issue: '商品包装破损，希望平台尽快处理',
          phone: '13800138000'
        })
      )
    );

    const result = await dispatchContentExtract(createAfterSaleProps());

    expect(result.data).toMatchObject({
      success: true,
      customerName: '李四',
      orderNo: '',
      productName: '',
      issue: '商品包装破损，希望平台尽快处理'
    });
    expect(result.data).not.toHaveProperty('phone');
    expect(result.data?.[NodeOutputKeyEnum.contextExtractFields]).toBe(
      JSON.stringify({
        customerName: '李四',
        issue: '商品包装破损，希望平台尽快处理',
        orderNo: '',
        productName: ''
      })
    );
  });
});
