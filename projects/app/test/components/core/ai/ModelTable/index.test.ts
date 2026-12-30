import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';

const mocks = vi.hoisted(() => ({
  useModelQuery: vi.fn(),
  useRequest: vi.fn(),
  getUserModelCatalog: vi.fn(),
  getPublicModelCatalog: vi.fn()
}));
vi.mock('@/web/core/ai/model/catalogApi', () => ({
  getUserModelCatalog: mocks.getUserModelCatalog,
  getPublicModelCatalog: mocks.getPublicModelCatalog
}));
vi.mock('@/web/core/ai/model/useModelQuery', () => ({ useModelQuery: mocks.useModelQuery }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({ useRequest: mocks.useRequest }));
vi.mock('@/web/support/user/useUserStore', () => ({ useUserStore: () => ({}) }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { date?: string }) => (params?.date ? `${key}:${params.date}` : key),
    i18n: { language: 'en' }
  })
}));
vi.mock('@fastgpt/web/hooks/useVirtualView', () => ({
  useVirtualListView: ({ data }: { data: unknown[] }) => ({
    virtualDataList: data.map((data, index) => ({ data, index })),
    topPlaceholderHeight: 0,
    bottomPlaceholderHeight: 0
  })
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableLayout: ({ renderBody }: { renderBody: () => React.ReactNode }) => renderBody()
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({
  useCopyData: () => ({ copyData: vi.fn() })
}));
vi.mock('@/components/core/ai/ModelListFilters', () => ({ default: () => null }));
vi.mock('@/components/core/ai/ModelScopeCell', () => ({ default: () => null }));
vi.mock('@/components/core/ai/ModelCapabilityTags', () => ({ default: () => null }));
vi.mock('@/components/core/ai/PriceTiersLabel', () => ({ default: () => null }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));

import ModelTable from '@/components/core/ai/ModelTable';

const providers = ['a', 'b'].map((provider) => ({
  provider,
  value: { en: provider, 'zh-CN': provider, 'zh-Hant': provider },
  avatar: ''
}));
const models = [
  {
    name: 'team-b',
    scope: ModelScopeEnum.team,
    provider: 'b',
    tmbId: 'member',
    sourceMember: { name: 'Creator B', avatar: '/avatar-b.png', status: 'active' as const }
  },
  {
    name: 'team-a',
    scope: ModelScopeEnum.team,
    provider: 'a',
    tmbId: 'member',
    sourceMember: { name: 'Creator A', avatar: '/avatar-a.png', status: 'active' as const }
  },
  { name: 'shared-b', scope: ModelScopeEnum.team, provider: 'b', tmbId: 'other-member' },
  { name: 'shared-a', scope: ModelScopeEnum.team, provider: 'a', tmbId: 'other-member' },
  { name: 'system-b', scope: ModelScopeEnum.system, provider: 'b' },
  { name: 'system-a', scope: ModelScopeEnum.system, provider: 'a' }
].map((model) => ({
  ...model,
  modelId: model.name,
  model: model.name,
  type: ModelTypeEnum.llm,
  config: {},
  isActive: true
}));

/** 渲染真实表体，虚拟窗口展开全部 fixture，直接验证用户看到的行顺序与创建人列内容。 */
const renderTable = (permissionConfig: boolean) => {
  const dom = new JSDOM(
    renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(ModelTable, { permissionConfig })
      )
    )
  );
  dom.window.document.querySelectorAll('style').forEach((style) => style.remove());
  const rows = Array.from(dom.window.document.querySelectorAll('tbody tr'));
  const names = rows.map((row) => row.querySelector('td button[data-row-action]')?.textContent);
  const labels = rows.map((row) => row.querySelector('td')?.textContent);
  const creators = rows.map((row) => row.querySelectorAll('td')[2]?.textContent);
  dom.window.close();
  return { names, creators, labels };
};

describe('ModelTable display ordering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const catalog = { models, providers, defaultModelIds: {} };
    mocks.useModelQuery.mockReturnValue({ data: catalog });
    mocks.useRequest.mockReturnValue({
      data: { ...catalog, models: models.filter((model) => model.scope === ModelScopeEnum.system) }
    });
    mocks.getUserModelCatalog.mockResolvedValue({ version: 'custom-version', data: catalog });
  });

  it('requests the custom display catalog and renders its order and creator column across providers', async () => {
    const { names, creators } = renderTable(true);
    expect(names).toEqual(['team-b', 'team-a', 'shared-b', 'shared-a', 'system-b', 'system-a']);
    expect(creators).toEqual([
      'Creator B',
      'Creator A',
      '-',
      '-',
      'config_model:system_model',
      'config_model:system_model'
    ]);
    const query = mocks.useModelQuery.mock.calls[0][0];
    expect(query).toEqual(expect.objectContaining({ enabled: true, observeCatalog: false }));
    await query.read();
    expect(mocks.getUserModelCatalog).toHaveBeenCalledWith({
      orderBy: 'custom',
      includeSourceMember: true
    });
    expect(mocks.useRequest).toHaveBeenCalledWith(mocks.getPublicModelCatalog, { manual: true });
  });

  it('retains provider ordering for the public price table without creator or scope columns', () => {
    const { names } = renderTable(false);
    expect(names).toEqual(['system-a', 'system-b']);
    expect(mocks.useModelQuery).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(mocks.useRequest).toHaveBeenCalledWith(mocks.getPublicModelCatalog, { manual: false });
  });

  it('uses the warning flag for member tags and never shows warnings on public pricing', () => {
    const scheduled = {
      ...models[4],
      testMode: true,
      plannedDeprecationAt: '2099-03-30T16:00:00Z'
    };
    const catalog = {
      providers,
      models: [
        { ...scheduled, isUpcomingDeprecation: true },
        { ...models[5], testMode: true, isUpcomingDeprecation: true },
        { ...scheduled, modelId: 'later', isUpcomingDeprecation: false }
      ]
    };
    mocks.useModelQuery.mockReturnValue({ data: catalog });
    mocks.useRequest.mockReturnValue({ data: catalog });
    const member = renderTable(true);
    expect(member.labels[0]).toContain('common:model.deprecation_date:2099-03-31');
    expect(member.labels[1]).toContain('common:model.upcoming_deprecation');
    expect(member.labels.slice(0, 2).join('')).not.toContain('Beta');
    expect(member.labels[2]).not.toContain('deprecation');
    expect(member.labels[2]).toContain('Beta');
    const price = renderTable(false);
    expect(price.labels.join('')).not.toContain('deprecation');
    expect(price.labels[0]).toContain('Beta');
  });
});
