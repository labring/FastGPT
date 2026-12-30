import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import UsageDetail from '@/pageComponents/account/usage/UsageDetail';

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string) => (key === 'account_usage:model_unavailable' ? '模型不可用' : key)
  })
}));
// 仅去掉弹窗 Portal 和成员信息依赖，明细表格及列选择逻辑执行真实组件。
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@/pageComponents/account/usage/UsageMember', () => ({ UsageMember: () => null }));

/** 渲染实际明细，读取用户可见的表头和单元格，避免依赖样式或内部状态。 */
const renderTable = (
  list: UsageListItemResponseType['list'],
  {
    source = UsageSourceEnum.fastgpt,
    totalTokens
  }: Partial<Pick<UsageListItemResponseType, 'source' | 'totalTokens'>> = {}
) => {
  const usage: UsageListItemResponseType = {
    id: '68ad85a7463006c963799a07',
    time: new Date('2026-11-12T00:00:00Z'),
    appName: 'support.wallet.usage.Whisper',
    source,
    totalTokens,
    totalPoints: list.reduce((sum, item) => sum + item.amount, 0),
    list,
    sourceMember: { name: 'Member', status: TeamMemberStatusEnum.active }
  };
  const dom = new JSDOM(
    renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(UsageDetail, { usage, onClose: () => undefined })
      )
    )
  );
  try {
    dom.window.document.querySelectorAll('style').forEach((style) => style.remove());
    const text = (selector: string) =>
      Array.from(dom.window.document.querySelectorAll(selector), (element) => element.textContent);
    return {
      fields: text('dt'),
      headers: text('thead th'),
      charges: text('tbody td:first-child > div:first-child'),
      models: text('tbody td:first-child > div:nth-child(2) > span:last-child'),
      cells: text('tbody td:not(:first-child)'),
      bodyText: dom.window.document.body.textContent ?? ''
    };
  } finally {
    dom.window.close();
  }
};

it('stacks models under charges and aligns the points and optional counters across rows', () => {
  const { fields, headers, charges, models, cells, bodyText } = renderTable(
    [
      {
        moduleName: 'First',
        amount: 0,
        model: 'M',
        inputTokens: 0,
        cacheCreationTokens: 2,
        totalTokens: 2
      },
      { moduleName: 'Second', amount: 1, outputTokens: 3, cacheReadTokens: 1, totalTokens: 8 }
    ],
    { totalTokens: 10 }
  );
  expect(bodyText).toContain('common:support.wallet.usage.Whisper');
  expect(fields).toEqual([
    'account_usage:record_id:',
    'account_usage:user_type:',
    'account_usage:related_object:',
    'account_usage:source:',
    'account_usage:token_length:',
    'account_info:ai_points:'
  ]);
  expect(headers).toEqual([
    'account_usage:charge_item',
    'account_info:ai_points',
    'account_usage:input_token_length',
    'account_usage:output_token_length',
    'account_usage:cache_read_token_length',
    'account_usage:cache_creation_token_length'
  ]);
  expect(charges).toEqual(['First', 'Second']);
  expect(models).toEqual(['M']);
  expect(cells).toEqual(['0', '0', '—', '—', '2', '1', '—', '3', '1', '—']);
});

it('keeps the summary without a charge table for an empty record', () => {
  const { fields, headers } = renderTable([]);
  expect(fields).toContain('account_usage:token_length:');
  expect(headers).toEqual([]);
});

it('replaces points with token totals only for an entire free record with token usage', () => {
  const { headers, cells } = renderTable(
    [
      { moduleName: 'Generate', amount: 0, totalTokens: 187, count: 1 },
      { moduleName: 'Score', amount: 0, totalTokens: 813 }
    ],
    { totalTokens: 1000 }
  );
  expect(headers).toEqual([
    'account_usage:charge_item',
    'account_usage:token',
    'account_usage:count'
  ]);
  expect(cells).toEqual(['187', '1', '813', '—']);
});

it('keeps points when both totals are zero', () => {
  const { headers, cells } = renderTable([{ moduleName: 'Chat', amount: 0, totalTokens: 0 }], {
    totalTokens: 0
  });
  expect(headers).toEqual(['account_usage:charge_item', 'account_info:ai_points']);
  expect(cells).toEqual(['0']);
});

describe('UsageDetail STT quantities', () => {
  it('uses known detail totals when the record has no stored total, leaving missing totals blank', () => {
    const { headers, cells } = renderTable([
      { moduleName: 'STT', amount: 0, totalTokens: 77 },
      { moduleName: 'Old STT', amount: 0, tokens: 23 },
      {
        moduleName: 'Aggregate',
        amount: 0,
        itemType: UsageItemTypeEnum.workflowSummary,
        chargeItem: 'workflowSummary',
        inputTokens: 8,
        outputTokens: 2
      }
    ]);
    expect(headers).toEqual([
      'account_usage:charge_item',
      'account_usage:token',
      'account_usage:input_token_length',
      'account_usage:output_token_length'
    ]);
    expect(cells).toEqual(['77', '—', '—', '23', '—', '—', '—', '8', '2']);
  });

  it.each([
    { inputTokens: 125, outputTokens: 17 },
    { inputTokens: 125, outputTokens: 0 },
    { inputTokens: 0, outputTokens: 17 },
    { inputTokens: 0, outputTokens: 0 }
  ])('keeps split counters and uses their legacy total only when positive: %j', (quantities) => {
    const { headers, cells } = renderTable([
      {
        moduleName: 'common:support.wallet.usage.Whisper',
        modelId: 'model-1',
        chargeItem: 'stt',
        amount: 0,
        ...quantities
      }
    ]);
    const total = quantities.inputTokens + quantities.outputTokens;
    expect(headers).toEqual([
      'account_usage:charge_item',
      total > 0 ? 'account_usage:token' : 'account_info:ai_points',
      'account_usage:input_token_length',
      'account_usage:output_token_length'
    ]);
    expect(cells).toEqual([
      String(total),
      String(quantities.inputTokens),
      String(quantities.outputTokens)
    ]);
  });

  it('keeps missing quantities distinct from zero when historical and new usage share a table', () => {
    const { headers, cells } = renderTable([
      { moduleName: 'Old STT', amount: 1.25, tokens: 77 },
      { moduleName: 'New STT', amount: 1, duration: 3 },
      { moduleName: 'Duration STT', amount: 0, duration: 0 }
    ]);
    expect(headers).toEqual([
      'account_usage:charge_item',
      'account_info:ai_points',
      'account_usage:duration_seconds'
    ]);
    expect(cells).toEqual(['1.25', '—', '1', '3', '0', '0']);
  });
});

it('uses single-direction vector counts without joining partial counters on aggregated rows', () => {
  const { headers, cells } = renderTable([
    {
      moduleName: 'account_usage:embedding_index',
      chargeItem: 'training_vector',
      itemType: UsageItemTypeEnum.training_vector,
      amount: 0,
      inputTokens: 30
    },
    {
      moduleName: 'account_usage:embedding_index',
      chargeItem: 'embedding',
      amount: 0,
      inputTokens: 21
    },
    {
      moduleName: 'account_usage:qa',
      chargeItem: 'training_qa',
      itemType: UsageItemTypeEnum.training_qa,
      amount: 0,
      inputTokens: 20,
      outputTokens: 5
    },
    { moduleName: 'Chat', chargeItem: 'chat', amount: 0, inputTokens: 12 }
  ]);
  expect(headers[1]).toBe('account_usage:token');
  expect(cells).toEqual(['30', '30', '—', '21', '21', '—', '—', '20', '5', '—', '12', '—']);
});

it('preserves model names, unavailable models and historical model identifiers', () => {
  const { models } = renderTable([
    { moduleName: 'Deleted', amount: 0, model: 'account_usage:model_unavailable' },
    { moduleName: 'Current', amount: 0, model: 'M' },
    { moduleName: 'Old', amount: 0, modelId: 'legacy-model' }
  ]);
  expect(models).toEqual(['模型不可用', 'M', 'legacy-model']);
});

it('displays distinct charge labels for media parsing, chat and agent calls', () => {
  const { charges } = renderTable(
    ['training_audioParse', 'training_videoParse', 'chat', 'agentCall'].map((chargeItem) => ({
      chargeItem,
      moduleName: 'Model',
      amount: 0
    }))
  );
  expect(charges).toEqual([
    'account_usage:audio_parse',
    'account_usage:video_parse',
    'account_usage:charge_chat',
    'account_usage:charge_agentCall'
  ]);
});

it('shows the translated charge and multiple models together with the usage count', () => {
  const { charges, models, cells, headers } = renderTable([
    {
      moduleName: 'User node-1',
      amount: 0,
      chargeItem: 'evaluation_generateAnswer',
      itemType: UsageItemTypeEnum.evaluation_generateAnswer,
      modelId: '__multiple__',
      count: 1,
      inputTokens: 8,
      outputTokens: 2
    }
  ]);
  expect(headers.at(-1)).toBe('account_usage:count');
  expect(charges).toEqual(['account_usage:charge_evaluation_generateAnswer']);
  expect(models).toEqual(['account_usage:multiple_models']);
  expect(cells).toEqual(['0', '8', '2', '1']);
});

describe('UsageDetail cache token columns', () => {
  it('retains explicit zero cache counters and distinguishes absent counters', () => {
    const { headers, cells } = renderTable([
      { moduleName: 'Historical zero', amount: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      { moduleName: 'No cache', amount: 1 }
    ]);
    expect(headers).toEqual([
      'account_usage:charge_item',
      'account_info:ai_points',
      'account_usage:cache_read_token_length',
      'account_usage:cache_creation_token_length'
    ]);
    expect(cells).toEqual(['0', '0', '0', '1', '—', '—']);
  });

  it.each([
    ['cacheReadTokens', 'account_usage:cache_read_token_length'],
    ['cacheCreationTokens', 'account_usage:cache_creation_token_length']
  ] as const)('shows %s including zero when the other counter is absent', (key, header) => {
    const { headers, cells } = renderTable([
      { moduleName: 'Cached', amount: 1, [key]: 128 },
      { moduleName: 'Uncached', amount: 2, [key]: 0 }
    ]);
    expect(headers).toEqual(['account_usage:charge_item', 'account_info:ai_points', header]);
    expect(cells).toEqual(['1', '128', '2', '0']);
  });

  it('renders common:UnKnow when usage source is unknown or an unrecognized cross-version string', () => {
    expect(
      renderTable([{ moduleName: 'Chat', amount: 1 }], { source: UNKNOWN_ENUM_VALUE }).bodyText
    ).toContain('common:UnKnow');
    expect(
      renderTable([{ moduleName: 'Chat', amount: 1 }], {
        source: 'future_source' as UsageListItemResponseType['source']
      }).bodyText
    ).toContain('common:UnKnow');
  });
});
