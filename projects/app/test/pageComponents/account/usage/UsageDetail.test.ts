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
  source: UsageListItemResponseType['source'] = UsageSourceEnum.fastgpt
) => {
  const usage: UsageListItemResponseType = {
    id: '68ad85a7463006c963799a07',
    time: new Date('2026-11-12T00:00:00Z'),
    appName: 'support.wallet.usage.Whisper',
    source,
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
    const text = (selector: string) =>
      Array.from(dom.window.document.querySelectorAll(selector), (element) => element.textContent);
    return {
      fields: text('dt'),
      headers: text('thead th'),
      cells: text('tbody td'),
      bodyText: dom.window.document.body.textContent ?? ''
    };
  } finally {
    dom.window.close();
  }
};

it('keeps all summary fields and aligns optional charge columns across rows', () => {
  const { fields, headers, cells, bodyText } = renderTable([
    { moduleName: 'First', amount: 0, model: 'M', inputTokens: 0, cacheCreationTokens: 2 },
    { moduleName: 'Second', amount: 1, outputTokens: 3, cacheReadTokens: 1, totalTokens: 8 }
  ]);
  expect(bodyText).toContain('common:support.wallet.usage.Whisper');
  expect(fields).toEqual([
    'account_usage:record_id:',
    'account_usage:user_type:',
    'account_usage:related_object:',
    'account_usage:source:',
    'account_usage:token_length:',
    'account_usage:points_value:'
  ]);
  expect(headers).toEqual([
    'common:Name',
    'account_usage:ai_model',
    'account_usage:input_token_length',
    'account_usage:output_token_length',
    'common:model.cache_read_price',
    'common:model.cache_creation_price',
    'account_usage:token',
    'account_usage:points_value'
  ]);
  expect(cells).toEqual([
    'First',
    'M',
    '0',
    '—',
    '—',
    '2',
    '—',
    '0',
    'Second',
    '—',
    '—',
    '3',
    '1',
    '—',
    '8',
    '1'
  ]);
});

describe('UsageDetail STT quantities', () => {
  it.each([
    { quantity: { totalTokens: 77 }, header: 'account_usage:token', value: '77' },
    { quantity: { totalTokens: 0 }, header: 'account_usage:token', value: '0' },
    { quantity: { duration: 3 }, header: 'account_usage:duration_seconds', value: '3' },
    { quantity: { duration: 0 }, header: 'account_usage:duration_seconds', value: '0' },
    { quantity: { tokens: 77 }, header: 'account_usage:token', value: '77' }
  ])('shows only the stored quantity column for $quantity', ({ quantity, header, value }) => {
    const { headers, cells } = renderTable([{ moduleName: 'STT', amount: 1.25, ...quantity }]);
    expect(headers).toEqual(['common:Name', header, 'account_usage:points_value']);
    expect(cells).toEqual(['STT', value, '1.25']);
  });

  it.each([
    { inputTokens: 125, outputTokens: 17 },
    { inputTokens: 125, outputTokens: 0 },
    { inputTokens: 0, outputTokens: 17 },
    { inputTokens: 0, outputTokens: 0 }
  ])(
    'shows split counters including zero and their total without duration column: %j',
    (quantities) => {
      const { headers, cells } = renderTable([{ moduleName: 'STT', amount: 0, ...quantities }]);
      expect(headers).toEqual([
        'common:Name',
        'account_usage:input_token_length',
        'account_usage:output_token_length',
        'account_usage:token',
        'account_usage:points_value'
      ]);
      expect(cells).toEqual([
        'STT',
        String(quantities.inputTokens),
        String(quantities.outputTokens),
        String(quantities.inputTokens + quantities.outputTokens),
        '0'
      ]);
    }
  );

  it('keeps missing quantities distinct from zero when historical and new usage share a table', () => {
    const { headers, cells } = renderTable([
      { moduleName: 'Old STT', amount: 1.25, tokens: 77 },
      { moduleName: 'Duration STT', amount: 0, duration: 0 }
    ]);
    expect(headers).toEqual([
      'common:Name',
      'account_usage:token',
      'account_usage:duration_seconds',
      'account_usage:points_value'
    ]);
    expect(cells).toEqual(['Old STT', '77', '—', '1.25', 'Duration STT', '—', '0', '0']);
  });
});

it('translates the unavailable model marker and preserves a model name', () => {
  const { cells } = renderTable([
    { moduleName: 'Deleted', amount: 0, model: 'account_usage:model_unavailable' },
    { moduleName: 'Current', amount: 0, model: 'M' }
  ]);
  expect(cells).toEqual(['Deleted', '模型不可用', '0', 'Current', 'M', '0']);
});

it('displays distinct charge labels for media parsing, chat and agent calls', () => {
  const { cells } = renderTable(
    ['training_audioParse', 'training_videoParse', 'chat', 'agentCall'].map((chargeItem) => ({
      chargeItem,
      moduleName: 'Model',
      amount: 0
    }))
  );
  expect(cells.filter((_, index) => index % 2 === 0)).toEqual([
    'account_usage:audio_parse',
    'account_usage:video_parse',
    'account_usage:charge_chat',
    'account_usage:charge_agentCall'
  ]);
});

it('uses translated charge names and does not invent a total for partial aggregated directions', () => {
  const { cells, headers } = renderTable([
    {
      moduleName: 'User node-1',
      amount: 0,
      chargeItem: 'workflowSummary',
      itemType: UsageItemTypeEnum.workflowSummary,
      modelId: '__multiple__',
      inputTokens: 8,
      outputTokens: 2
    }
  ]);
  expect(headers).not.toContain('account_usage:token');
  expect(cells).toEqual([
    'account_usage:charge_workflowSummary',
    'account_usage:multiple_models',
    '8',
    '2',
    '0'
  ]);
});

describe('UsageDetail cache token columns', () => {
  it('retains explicit zero cache counters and distinguishes absent counters', () => {
    const { headers, cells } = renderTable([
      { moduleName: 'Historical zero', amount: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      { moduleName: 'No cache', amount: 1 }
    ]);
    expect(headers).toEqual([
      'common:Name',
      'common:model.cache_read_price',
      'common:model.cache_creation_price',
      'account_usage:points_value'
    ]);
    expect(cells).toEqual(['Historical zero', '0', '0', '0', 'No cache', '—', '—', '1']);
  });

  it.each([
    ['cacheReadTokens', 'common:model.cache_read_price'],
    ['cacheCreationTokens', 'common:model.cache_creation_price']
  ] as const)('shows %s including zero when the other counter is absent', (key, header) => {
    const { headers, cells } = renderTable([
      { moduleName: 'Cached', amount: 1, [key]: 128 },
      { moduleName: 'Uncached', amount: 2, [key]: 0 }
    ]);
    expect(headers).toEqual(['common:Name', header, 'account_usage:points_value']);
    expect(cells).toEqual(['Cached', '128', '1', 'Uncached', '0', '2']);
  });

  it('renders common:UnKnow when usage source is unknown or an unrecognized cross-version string', () => {
    expect(renderTable([{ moduleName: 'Chat', amount: 1 }], UNKNOWN_ENUM_VALUE).bodyText).toContain(
      'common:UnKnow'
    );
    expect(
      renderTable(
        [{ moduleName: 'Chat', amount: 1 }],
        'future_source' as UsageListItemResponseType['source']
      ).bodyText
    ).toContain('common:UnKnow');
  });
});
