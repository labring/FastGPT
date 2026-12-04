import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelImpactItem,
  ModelImpactSummaryResponse,
  ModelReferenceSourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getModelTestDefaults } from '@test/modelCache';
import {
  getInvalidModelImpactExists,
  getInvalidModelImpactSummary,
  getModelImpactExists,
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
    isLoading
  }: React.PropsWithChildren<{ footer: React.ReactNode; h?: string; isLoading?: boolean }>) =>
    React.createElement(
      'section',
      { 'data-height': h, 'data-loading': String(Boolean(isLoading)) },
      children,
      footer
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
  getInvalidModelImpactExists: vi.fn(),
  getInvalidModelImpactSummary: vi.fn(),
  getModelImpactExists: vi.fn(),
  getModelImpactSummary: vi.fn(),
  getModelReferenceSources: vi.fn(),
  postReplaceModelReferences: vi.fn()
}));

const makeSources = (
  models: Array<{ modelId: string; isActive?: boolean; isUpcomingDeprecation?: boolean }>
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

  it('queries disabled references independently when there are no invalid references', async () => {
    vi.mocked(getModelReferenceSources).mockResolvedValue(
      makeSources([
        { modelId: 'disabled-1', isActive: false },
        { modelId: 'upcoming-1', isActive: true, isUpcomingDeprecation: true },
        { modelId: 'active-1', isActive: true }
      ])
    );
    vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: false });
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getInvalidModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledTimes(2);
    expect(getModelImpactExists).toHaveBeenCalledWith({ modelIds: ['disabled-1'] });
    expect(getModelImpactExists).toHaveBeenCalledWith({ modelIds: ['upcoming-1'] });
    expect(status.badges).toEqual({ invalid: false, disabled: true, upcoming: true });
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
    vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: true });
    vi.mocked(getModelImpactExists).mockResolvedValue({ exists: true });

    const status = await loadModelReferenceStatus();

    expect(getInvalidModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledTimes(1);
    expect(getModelImpactExists).toHaveBeenCalledWith({
      modelIds: ['disabled-1', 'disabled-upcoming']
    });
    expect(status.badges).toEqual({ invalid: true, disabled: true, upcoming: false });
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
    null,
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
  items: modelIds.map((modelId) => ({ modelId, status, appCount: 1, datasetCount: 0 })),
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
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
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
    vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: false });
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
    await click('config_model:replace_all_tab');
    await select('source', 'upcoming-1');
    expect(targets()).toEqual(['', 'upcoming-2', 'active-llm']);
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
      expect(getInvalidModelImpactSummary).not.toHaveBeenCalled();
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
    vi.mocked(getInvalidModelImpactExists).mockRejectedValueOnce(new Error('Badge lookup failed'));
    vi.mocked(postReplaceModelReferences).mockResolvedValue({ completed: true });

    await click('config_model:replace_action');

    expect(getModelImpactSummary).toHaveBeenCalledTimes(2);
    expect(findButton('config_model:replace_upcoming_tab')?.outerHTML).toContain('data-count="1"');
    expect(findButton('config_model:replace_impact_retry')).toBeDefined();
    expect(callbacks.close).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    'requires every visible target and confirms rebuild only for affected indexes (%s)',
    async (count) => {
      vi.mocked(getInvalidModelImpactExists).mockResolvedValue({ exists: true });
      vi.mocked(getInvalidModelImpactSummary).mockResolvedValue(
        getSummary(['removed-llm'], { status: 'invalid', embeddingDatasetCount: count })
      );
      vi.mocked(postReplaceModelReferences).mockResolvedValue({ completed: false });
      await render();
      await select('llm', 'target-llm');
      expect(findButton('config_model:replace_action')?.disabled).toBe(true);
      await select('tts', 'target-tts');
      expect(findButton('config_model:replace_action')?.disabled).toBe(true);
      await select('rerank', 'target-rerank');

      if (count > 0) {
        expect(findButton('config_model:replace_action')?.disabled).toBe(true);
        await select('embedding', 'target-embedding');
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
        expect(getSelector('embedding')).toBeNull();
        expect(findButton('config_model:replace_action')?.disabled).toBe(false);
        await click('config_model:replace_action');
        expect(callbacks.confirm).not.toHaveBeenCalled();
      }
      expect(postReplaceModelReferences).toHaveBeenCalledWith({
        mode: 'invalid',
        replacements: {
          llmModelId: 'target-llm',
          ttsModelId: 'target-tts',
          rerankModelId: 'target-rerank',
          ...(count > 0 && { embeddingModelId: 'target-embedding' })
        }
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
