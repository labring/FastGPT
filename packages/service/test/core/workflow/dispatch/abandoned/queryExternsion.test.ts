import { expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { UsageItemTypeEnum as Item } from '@fastgpt/global/support/wallet/usage/constants';
import { usageTokens } from '@fastgpt/global/support/wallet/usage/tools';
import { graphNode, runGraph } from '../testUtils/workflowGraph';

const { queryExtension } = vi.hoisted(() => ({ queryExtension: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/functions/queryExtension', () => ({ queryExtension }));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getTeamModelHandle: async () => ({
    getDefaultModelData: () => ({
      type: 'embedding',
      scope: 'system',
      modelId: 'vector',
      pricing: { unitPrice: 1000000 }
    })
  })
}));
vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadWorkflowModelResource: async () => ({
    type: 'llm',
    scope: 'system',
    modelId: 'rewrite',
    name: 'Rewrite',
    pricing: { tiers: [{ inputPrice: 1000000, outputPrice: 1000000 }] }
  })
}));

it.each([
  { inputTokens: 7, outputTokens: 2, calls: undefined, totals: [9] },
  { inputTokens: 7, outputTokens: 100, calls: [{ inputTokens: 7, outputTokens: 0 }], totals: [7] },
  {
    inputTokens: 7,
    outputTokens: 2,
    calls: [{ inputTokens: 7, outputTokens: 2, totalTokens: 14 }],
    totals: [14]
  },
  {
    inputTokens: 9,
    outputTokens: 4,
    calls: [
      { inputTokens: 7, outputTokens: 2 },
      { inputTokens: 2, outputTokens: 2 }
    ],
    totals: [9, 4]
  }
])(
  'preserves legacy query extension calls and charges embedding once: $calls',
  async ({ totals, ...usage }) => {
    queryExtension.mockResolvedValueOnce({
      ...usage,
      extensionQueries: ['rewrite'],
      embeddingCalled: true,
      embeddingTokens: 4
    });
    const node = graphNode({
      id: 'legacy',
      type: FlowNodeTypeEnum.queryExtension,
      isEntry: true,
      params: { userChatInput: 'question' }
    });
    const { result } = await runGraph({ nodes: [node] });
    const rows = result.flowUsages;
    expect(rows.map(usageTokens)).toEqual([...totals, 4]);
    // 单价为每 Token 一积分，续写的最后一行承接整次请求的计价结果。
    const calls = usage.calls ?? [
      { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
    ];
    expect(rows).toMatchObject([
      ...calls.map((call, i) => ({
        ...call,
        itemType: Item.queryExtension,
        modelId: 'rewrite',
        totalPoints: i === calls.length - 1 ? usage.inputTokens + usage.outputTokens : 0
      })),
      { itemType: Item.queryExtensionEmbedding, modelId: 'vector', totalPoints: 4 }
    ]);
  }
);
