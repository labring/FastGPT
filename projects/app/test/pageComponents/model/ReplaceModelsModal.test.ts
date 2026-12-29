import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { theme } from '@fastgpt/web/styles/theme';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ModelImpactItem,
  ModelImpactSummaryResponse,
  ModelReferenceSourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getModelTestDefaults } from '@test/modelCache';
import {
  getModelImpactExists,
  getModelImpactResources,
  getModelImpactSummary,
  getModelReferenceSources,
  postReplaceModelReferences
} from '@/web/core/ai/model/api';
import ReplaceModelsModal, {
  loadModelReferenceStatus
} from '@/pageComponents/model/ReplaceModelsModal';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';

const callbacks = vi.hoisted(() => ({
  toast: vi.fn(),
  confirm: vi.fn(),
  close: vi.fn(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}));
vi.mock('next-i18next', () => ({ useTranslation: callbacks.useTranslation }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: callbacks.useTranslation
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: callbacks.toast }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => {
    const [openState, setOpenState] = React.useState<{
      onConfirm?: () => void | Promise<void>;
      requesting: boolean;
    }>({ requesting: false });
    return {
      openConfirm:
        ({ onConfirm }: { onConfirm: () => void | Promise<void> }) =>
        () => {
          callbacks.confirm(onConfirm);
          setOpenState({ onConfirm, requesting: false });
        },
      ConfirmModal: ({ isLoading }: { isLoading?: boolean }) =>
        openState.onConfirm
          ? React.createElement(
              'div',
              { 'data-testid': 'confirm-modal' },
              React.createElement(
                'button',
                {
                  type: 'button',
                  'data-testid': 'confirm-modal-ok',
                  disabled: Boolean(isLoading || openState.requesting),
                  onClick: async () => {
                    const cb = openState.onConfirm;
                    setOpenState((prev) => ({ ...prev, requesting: true }));
                    await cb?.();
                    setOpenState({ requesting: false });
                  }
                },
                Boolean(isLoading || openState.requesting)
                  ? React.createElement('span', { className: 'chakra-spinner' })
                  : null,
                'confirm-ok'
              )
            )
          : null
    };
  }
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({
    children,
    footer,
    h,
    isLoading,
    onClose,
    'aria-label': label
  }: React.PropsWithChildren<{
    footer: React.ReactNode;
    h?: string;
    isLoading?: boolean;
    onClose?: () => void;
    'aria-label'?: string;
  }>) =>
    React.createElement(
      'section',
      { 'aria-label': label, 'data-height': h, 'data-loading': String(Boolean(isLoading)) },
      children,
      footer,
      label?.endsWith('_count')
        ? React.createElement('button', { onClick: onClose }, 'close-impact')
        : null
    )
}));
vi.mock('@/web/core/ai/model/modelData', () => ({
  getModelReadIdentity: () => ({ key: 'owner' })
}));
vi.mock('@/components/Badge', () => ({
  default: ({ children, count }: React.PropsWithChildren<{ count: number }>) =>
    React.createElement('span', { 'data-count': count }, children)
}));
vi.mock('@/components/Select/AIModelSelector', () => ({
  default: ({
    list,
    modelType,
    value,
    isDisabled,
    onChange
  }: {
    list?: { value: string }[];
    modelType: string;
    value?: string;
    isDisabled?: boolean;
    onChange: (value: string) => void;
  }) =>
    React.createElement(
      'select',
      {
        'aria-label': modelType,
        value: value ?? '',
        disabled: Boolean(isDisabled),
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onChange(e.target.value)
      },
      ['', ...(list?.map(({ value }) => value) ?? [`target-${modelType}`])].map((id) =>
        React.createElement('option', { key: id, value: id }, id)
      )
    )
}));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleRowSelect', () => ({
  default: ({
    list,
    ButtonProps,
    onSelect
  }: {
    list: { value: string; children: { value: string }[] }[];
    ButtonProps?: { isDisabled?: boolean };
    onSelect: (values: string[]) => void;
  }) =>
    React.createElement(
      'select',
      {
        'aria-label': 'source',
        disabled: Boolean(ButtonProps?.isDisabled),
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => {
          const group = list.find(({ children }) =>
            children.some(({ value }) => value === e.target.value)
          );
          if (group) onSelect([group.value, e.target.value]);
        }
      },
      React.createElement('option', { value: '' }),
      list.flatMap(({ children }) =>
        children.map(({ value }) => React.createElement('option', { key: value, value }, value))
      )
    )
}));

vi.mock('@/web/core/ai/model/api', () => ({
  getModelImpactExists: vi.fn(),
  getModelImpactResources: vi.fn(),
  getModelImpactSummary: vi.fn(),
  getModelReferenceSources: vi.fn(),
  postReplaceModelReferences: vi.fn()
}));

const makeSources = (
  models: Array<
    Pick<
      ModelReferenceSourcesResponse['models'][number],
      'modelId' | 'isActive' | 'isUpcomingDeprecation'
    > &
      Partial<Pick<ModelReferenceSourcesResponse['models'][number], 'type'>>
  >
): ModelReferenceSourcesResponse => {
  const { llm } = getModelTestDefaults();
  if (!llm) throw new Error('Expected the default LLM test fixture');
  return {
    models: models.map((item) => ({
      ...llm,
      model: item.modelId,
      name: item.modelId,
      ...item
    })),
    providers: []
  };
};

describe('loadModelReferenceStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries disabled and upcoming references independently', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'upcoming-1', isActive: true, isUpcomingDeprecation: true },
        { modelId: 'active-1', isActive: true }
      ])
    );
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getModelImpactExists).toHaveBeenCalledTimes(2);
    expect(getModelImpactExists).toHaveBeenCalledWith({ modelIds: ['disabled-1'] });
    expect(getModelImpactExists).toHaveBeenCalledWith({ modelIds: ['upcoming-1'] });
    expect(status.badges).toEqual({ disabled: true, upcoming: true });
    expect(status.hasAnyBadge).toBe(true);
  });

  it('queries a disabled deprecation only in the disabled group', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'disabled-upcoming', isActive: false, isUpcomingDeprecation: true },
        { modelId: 'active-1', isActive: true }
      ])
    );
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledWith({
      modelIds: ['disabled-1', 'disabled-upcoming']
    });
    expect(status.badges).toEqual({ disabled: true, upcoming: false });
    expect(status.hasAnyBadge).toBe(true);
  });
});

const Fixture = () => {
  const statusQuery = useModelQuery({
    queryKey: 'replacement-status',
    keepPreviousData: true,
    observeCatalog: false,
    read: loadModelReferenceStatus
  });
  return React.createElement(
    ChakraProvider,
    { theme },
    React.createElement(ReplaceModelsModal, {
      statusQuery,
      onClose: callbacks.close,
      onSubmitted: statusQuery.refresh
    })
  );
};

const getSummary = (
  modelIds: string[],
  {
    status = 'upcoming_deprecation',
    embeddingDatasetCount = 0
  }: { status?: ModelImpactItem['status']; embeddingDatasetCount?: number } = {}
): ModelImpactSummaryResponse => ({
  items: modelIds.map((modelId) => ({
    modelId,
    status,
    source: ModelScopeEnum.system,
    type: ModelTypeEnum.llm,
    name: modelId,
    appCount: 1,
    datasetCount: 0
  })),
  appCount: modelIds.length,
  datasetCount: embeddingDatasetCount,
  embeddingDatasetCount
});

describe('ReplaceModelsModal', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;
  let upcomingSources: ModelReferenceSourcesResponse;

  beforeEach(async () => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
    for (const key of [
      'window',
      'document',
      'Element',
      'Node',
      'HTMLElement',
      'Image',
      'Event',
      'getComputedStyle',
      'requestAnimationFrame',
      'cancelAnimationFrame'
    ] as const) {
      vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
    }
    vi.stubGlobal('self', dom.window);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.matchMedia = vi.fn((media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true)
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    upcomingSources = makeSources([
      { modelId: 'upcoming-1', isActive: true, isUpcomingDeprecation: true },
      { modelId: 'upcoming-2', isActive: true, isUpcomingDeprecation: true },
      { modelId: 'active-llm', isActive: true }
    ]);
    vi.mocked(getModelReferenceSources).mockResolvedValue(upcomingSources);
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });
    vi.mocked(getModelImpactSummary).mockImplementation(async () => getSummary(['upcoming-1']));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const render = async () => {
    await act(async () => root.render(React.createElement(Fixture)));
  };
  const findButton = (key: string) =>
    Array.from(container.querySelectorAll('button')).find((button) => button.textContent === key);
  const click = async (key: string) => {
    const button = findButton(key);
    if (!button) throw new Error(`Missing button: ${key}`);
    await act(async () => button.click());
  };
  const getSelector = (name: string) =>
    container.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
  const select = async (name: string, value: string) => {
    const field = getSelector(name);
    if (!field) throw new Error(`Missing selector: ${name}`);
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const targets = () => Array.from(getSelector('llm')?.options ?? []).map(({ value }) => value);

  it('excludes deprecated targets only on the upcoming tab', async () => {
    await render();
    expect(targets()).toEqual(['', 'active-llm']);
    expect(container.textContent).not.toContain('common:model.upcoming_deprecation');
    expect(findButton('config_model:replace_dataset_count')).toBeUndefined();
    await click('config_model:replace_all_tab');
    await select('source', 'upcoming-1');
    expect(targets()).toEqual(['', 'upcoming-2', 'active-llm']);
  });

  it('makes the source date tooltip keyboard accessible on the upcoming tab', async () => {
    upcomingSources.models[0].plannedDeprecationAt = new Date('2099-03-30T16:00:00Z');
    await render();

    const warning = Array.from(container.querySelectorAll('span')).find(
      (node) => node.textContent === 'common:model.upcoming_deprecation'
    );
    expect(warning?.closest('[tabindex="0"]')).toBeTruthy();
  });

  it('localizes the migrated source and omits the status tag on the disabled tab', async () => {
    const placeholderId = '0000000000000000000000e1';
    const sources = makeSources([
      { modelId: placeholderId, isActive: false, type: ModelTypeEnum.embedding }
    ]);
    sources.models[0].name = 'Unavailable embedding model';
    vi.mocked(getModelReferenceSources).mockResolvedValue(sources);
    vi.mocked(getModelImpactSummary).mockResolvedValue(
      getSummary([placeholderId], { status: 'disabled' })
    );
    await render();

    expect(container.textContent).toContain('config_model:personal_model_deleted');
    expect(container.textContent).not.toContain('Unavailable embedding model');
    expect(container.textContent).not.toContain('config_model:replace_inactive');
  });

  it('keeps affected resources accessible when the impact status is unknown', async () => {
    vi.mocked(getModelImpactSummary).mockResolvedValue(
      getSummary(['upcoming-1'], { status: 'unknown' })
    );
    const id = '68ad85a7463006c963799a05';
    vi.mocked(getModelImpactResources).mockResolvedValue({
      total: 1,
      list: [{ id, name: 'Affected', publishedVersionName: 'Production v3' }]
    });
    await render();

    expect(getSelector('llm')?.disabled).toBe(true);
    expect(findButton('config_model:replace_action')?.disabled).toBe(true);
    await click('config_model:replace_app_count');
    expect(container.querySelector('table')?.textContent).toContain('Production v3');
    expect(postReplaceModelReferences).not.toHaveBeenCalled();
  });

  it('offers one compact retry for failed impact resources and removes the alert on success', async () => {
    vi.mocked(getModelImpactResources)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        total: 1,
        list: [{ id: '68ad85a7463006c963799a05', name: 'Affected' }]
      });
    await render();
    await click('config_model:replace_app_count');

    const list = container.querySelector('table')!.parentElement!;
    expect(list.querySelectorAll('button')).toHaveLength(1);
    expect(list.querySelectorAll('[role="alert"]')).toHaveLength(1);
    const alert = list.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('common:request_error');
    const retry = alert.querySelector('button')!;
    expect(retry.textContent).toBe('config_model:retry');
    const style = window.getComputedStyle(retry);
    expect(style.height).toBe('24px');
    expect(style.background).toBe('var(--chakra-colors-white)');
    await click('config_model:retry');
    expect(vi.mocked(getModelImpactResources).mock.calls.map(([params]) => params.offset)).toEqual([
      0, 0
    ]);
    expect(list.textContent).toContain('Affected');
    expect(list.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows resource-specific columns without a manual load more control', async () => {
    const impact = getSummary(['upcoming-1']);
    impact.items[0].datasetCount = 1;
    vi.mocked(getModelImpactSummary).mockResolvedValue({ ...impact, datasetCount: 1 });
    const id = '68ad85a7463006c963799a05';
    await render();

    for (const [type, href] of [
      ['app', `/app/detail?appId=${id}&version=published`],
      ['dataset', `/dataset/detail?datasetId=${id}`]
    ] as const) {
      const publishedVersionName = type === 'app' ? 'Production v3' : undefined;
      const resource = { id, name: 'Affected', publishedVersionName };
      vi.mocked(getModelImpactResources).mockResolvedValue({
        total: 21,
        list: [
          resource,
          ...Array.from({ length: 19 }, (_, index) => ({
            id: (index + 1).toString(16).padStart(24, '0'),
            name: `Affected resource ${index + 1}`
          }))
        ]
      });
      await click(`config_model:replace_${type}_count`);
      expect(getModelImpactResources).toHaveBeenLastCalledWith(
        { modelId: 'upcoming-1', resourceType: type, offset: 0, pageSize: 20 },
        expect.any(AbortController)
      );
      const table = container.querySelector('table');
      expect(Array.from(table?.querySelectorAll('th') ?? [], (cell) => cell.textContent)).toEqual(
        type === 'app'
          ? ['chat:all_apps.title', 'common:Version', 'common:Action']
          : ['common:core.dataset.Dataset', 'common:Action']
      );
      const cells = table?.tBodies[0]?.rows[0]?.cells;
      expect(cells).toHaveLength(type === 'app' ? 3 : 2);
      expect(cells?.[0]?.querySelector('p')?.textContent).toBe('Affected');
      if (type === 'app') expect(cells?.[1]?.textContent).toBe(publishedVersionName);
      expect(table?.querySelector(`a[href="${href}"]`)?.textContent).toBe(
        'config_model:personal_view'
      );
      expect(table?.parentElement?.textContent).not.toContain('common:request_more');
      await click('close-impact');
      expect(container.querySelector(`a[href="${href}"]`)).toBeNull();
    }
  });

  it('omits a source from the disabled tab once its latest impact reports it as active', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'active-llm', isActive: true }
      ])
    );
    vi.mocked(getModelImpactSummary).mockResolvedValue(
      getSummary(['disabled-1'], { status: 'active' })
    );
    await render();
    expect(getModelImpactSummary).toHaveBeenCalledWith({ modelIds: ['disabled-1'] });
    expect(getSelector('llm')).toBeNull();
    expect(container.textContent).toContain('config_model:replace_no_disabled_models');
  });

  it.each([
    { completed: true, remaining: true, closes: false },
    { completed: true, remaining: false, closes: true },
    { completed: false, remaining: false, closes: false }
  ])(
    'refreshes the current tab and closes only on success with no badges (%#)',
    async ({ completed, remaining, closes }) => {
      await render();
      await select('llm', 'active-llm');
      let resolveSources: (sources: ModelReferenceSourcesResponse) => void = () => {};
      vi.mocked(getModelReferenceSources).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSources = resolve;
        })
      );
      vi.mocked(getModelImpactExists).mockResolvedValue({ exists: remaining });
      vi.mocked(getModelImpactSummary).mockResolvedValueOnce(
        getSummary(remaining ? ['upcoming-1'] : [])
      );
      vi.mocked(postReplaceModelReferences).mockResolvedValue({
        completed,
        ...(completed ? {} : { error: 'config_model:replace_conditions_changed' })
      });

      await click('config_model:replace_action');
      expect(container.querySelector('section')?.getAttribute('data-height')).toBe('600px');
      // 确认替换及后续刷新阶段：外层弹窗和页签内容不显示遮罩 loading，仅底部「替换」按钮处于 loading 态。
      expect(container.querySelector('section')?.getAttribute('data-loading')).toBe('false');
      expect(container.querySelectorAll('.chakra-spinner')).toHaveLength(1);
      const loadingReplaceButton = Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('config_model:replace_action')
      );
      expect(loadingReplaceButton?.querySelector('.chakra-spinner')).not.toBeNull();
      expect(loadingReplaceButton?.disabled).toBe(true);
      expect(container.querySelector('input[type="checkbox"]')).toBeNull();
      expect(postReplaceModelReferences).toHaveBeenCalledWith({
        mode: 'upcoming',
        replacements: [{ sourceModelId: 'upcoming-1', targetModelId: 'active-llm' }]
      });
      expect(findButton('config_model:replace_upcoming_tab')?.outerHTML).toContain(
        'data-count="1"'
      );
      expect(callbacks.close).not.toHaveBeenCalled();
      await act(async () => resolveSources(upcomingSources));

      expect(getModelImpactSummary).toHaveBeenCalledTimes(2);
      expect(getModelImpactSummary).toHaveBeenLastCalledWith({
        modelIds: ['upcoming-1', 'upcoming-2']
      });
      if (remaining) expect(targets()).toEqual(['', 'active-llm']);
      else expect(container.textContent).toContain('config_model:replace_no_upcoming_models');
      expect(callbacks.close).toHaveBeenCalledTimes(Number(closes));
      if (!completed) {
        expect(callbacks.toast).toHaveBeenCalledWith(
          expect.objectContaining({ description: 'config_model:replace_conditions_changed' })
        );
      }
    }
  );

  it('refreshes the active impact and retains the modal when the badge refresh fails', async () => {
    await render();
    await select('llm', 'active-llm');
    vi.mocked(getModelImpactExists).mockRejectedValueOnce(new Error('Badge lookup failed'));
    vi.mocked(postReplaceModelReferences).mockResolvedValue({ completed: true });

    await click('config_model:replace_action');

    expect(getModelImpactSummary).toHaveBeenCalledTimes(2);
    expect(findButton('config_model:replace_upcoming_tab')?.outerHTML).toContain('data-count="1"');
    expect(findButton('config_model:replace_impact_retry')).toBeDefined();
    expect(callbacks.close).not.toHaveBeenCalled();
  });

  it.each([ModelTypeEnum.llm, ModelTypeEnum.embedding])(
    'allows a single disabled %s replacement and confirms an embedding rebuild',
    async (type) => {
      const sources = makeSources([
        { modelId: 'disabled-llm', isActive: false },
        { modelId: 'deleted-embedding', type: ModelTypeEnum.embedding, isActive: false },
        { modelId: 'target-llm', isActive: true },
        { modelId: 'target-embedding', type: ModelTypeEnum.embedding, isActive: true }
      ]);
      vi.mocked(getModelReferenceSources).mockResolvedValue(sources);
      const summary = getSummary(['disabled-llm'], {
        status: 'disabled',
        embeddingDatasetCount: 1
      });
      summary.items.push({
        modelId: 'deleted-embedding',
        status: 'disabled',
        source: ModelScopeEnum.system,
        type: ModelTypeEnum.embedding,
        name: 'deleted-embedding',
        appCount: 0,
        datasetCount: 1
      });
      vi.mocked(getModelImpactSummary).mockResolvedValue(summary);
      vi.mocked(postReplaceModelReferences).mockResolvedValue({ completed: false });
      await render();
      expect(findButton('config_model:replace_invalid_tab')).toBeUndefined();
      expect(findButton('config_model:replace_disabled_tab')?.outerHTML).toContain(
        'data-count="1"'
      );
      const targetModelId = `target-${type}`;
      await select(type, targetModelId);

      if (type === ModelTypeEnum.embedding) {
        let resolveReplace!: (value: { completed: boolean }) => void;
        vi.mocked(postReplaceModelReferences).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveReplace = resolve;
            })
        );
        await click('config_model:replace_action');
        expect(postReplaceModelReferences).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="confirm-modal"]')).not.toBeNull();
        const okBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="confirm-modal-ok"]'
        );
        if (!okBtn) throw new Error('Missing confirm modal ok button');
        await act(async () => {
          okBtn.click();
        });
        // 二次确认后应立即关闭确认弹窗，由主弹窗「替换」按钮独占唯一 spinner。
        expect(container.querySelector('[data-testid="confirm-modal"]')).toBeNull();
        expect(container.querySelector('section')?.getAttribute('data-loading')).toBe('false');
        expect(container.querySelectorAll('.chakra-spinner')).toHaveLength(1);
        const loadingReplaceButton = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.includes('config_model:replace_action')
        );
        expect(loadingReplaceButton?.querySelector('.chakra-spinner')).not.toBeNull();
        await act(async () => resolveReplace({ completed: false }));
      } else {
        expect(findButton('config_model:replace_action')?.disabled).toBe(false);
        await click('config_model:replace_action');
        expect(callbacks.confirm).not.toHaveBeenCalled();
      }
      expect(postReplaceModelReferences).toHaveBeenCalledWith({
        mode: 'disabled',
        replacements: [
          {
            sourceModelId: type === ModelTypeEnum.embedding ? 'deleted-embedding' : 'disabled-llm',
            targetModelId
          }
        ]
      });
    }
  );

  it('disables editable row actions and tabs via keyboard and pointer while submitting', async () => {
    await render();
    await click('config_model:replace_all_tab');
    await select('source', 'upcoming-1');
    await select('llm', 'active-llm');

    let resolveReplace!: (value: { completed: boolean }) => void;
    vi.mocked(postReplaceModelReferences).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReplace = resolve;
        })
    );

    await click('config_model:replace_action');

    expect(postReplaceModelReferences).toHaveBeenCalledTimes(1);
    const tabsEl = container.querySelector('.chakra-tabs');
    expect(tabsEl?.closest('[inert]')).not.toBeNull();
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="config_model:replace_remove"]'
    );
    const addBtn = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('config_model:replace_add')
    );
    const upcomingTab = findButton('config_model:replace_upcoming_tab');
    expect(deleteBtn?.disabled).toBe(true);
    expect(addBtn?.disabled).toBe(true);
    expect(upcomingTab?.disabled).toBe(true);
    expect(getSelector('source')?.disabled).toBe(true);
    expect(getSelector('llm')?.disabled).toBe(true);

    // 提交期间即使通过键盘/编程方式触发按钮，也不得删除或新增替换行。
    await act(async () => {
      deleteBtn?.click();
      addBtn?.click();
    });
    expect(
      container.querySelectorAll('button[aria-label="config_model:replace_remove"]')
    ).toHaveLength(1);

    await act(async () => resolveReplace({ completed: false }));
  });
});
