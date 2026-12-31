import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import type { AIModelDocumentDataType } from '@fastgpt/global/core/ai/model/schema';
import type { ModelConfigListItem } from '@fastgpt/global/openapi/core/ai/model/api';

const apiMocks = vi.hoisted(() => ({
  getImportPreviewFromChannel: vi.fn(),
  getModelTemplates: vi.fn(),
  postImportModelsFromChannel: vi.fn(),
  getModelPresetStatus: vi.fn(),
  postSyncModelPresets: vi.fn(),
  postUploadModelPresets: vi.fn(),
  testModelChannel: vi.fn(),
  toast: vi.fn()
}));

vi.mock('@chakra-ui/react', () => {
  const asTag = (tag: string) => {
    const MockTag = ({
      children,
      display,
      onClick,
      'aria-live': ariaLive
    }: React.PropsWithChildren<{
      display?: string;
      onClick?: React.MouseEventHandler;
      'aria-live'?: React.AriaAttributes['aria-live'];
    }>) =>
      React.createElement(
        tag,
        { hidden: display === 'none', onClick, 'aria-live': ariaLive },
        children
      );
    MockTag.displayName = `Mock${tag}`;
    return MockTag;
  };
  const Box = asTag('div');
  const Button = ({
    children,
    onClick,
    isDisabled
  }: React.PropsWithChildren<{
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    isDisabled?: boolean;
  }>) => React.createElement('button', { onClick, disabled: isDisabled }, children);

  const Checkbox = ({
    isChecked,
    isDisabled,
    onChange,
    'aria-label': ariaLabel
  }: {
    isChecked?: boolean;
    isDisabled?: boolean;
    onChange?: React.ChangeEventHandler<HTMLInputElement>;
    'aria-label'?: string;
  }) =>
    React.createElement('input', {
      type: 'checkbox',
      checked: isChecked,
      disabled: isDisabled,
      onChange,
      'aria-label': ariaLabel
    });

  return {
    Box,
    Button,
    Checkbox,
    Flex: Box,
    Spinner: () => null,
    Switch: Checkbox,
    Table: asTag('table'),
    Tbody: asTag('tbody'),
    Td: asTag('td'),
    Th: asTag('th'),
    Thead: asTag('thead'),
    Tooltip: Box,
    Tr: asTag('tr')
  };
});

vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({
    Button,
    menuList
  }: {
    Button: React.ReactNode;
    menuList: Array<{
      children: Array<{ label: React.ReactNode; onClick?: () => void; disabled?: boolean }>;
    }>;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'model-preset-menu' },
      Button,
      ...menuList.flatMap((group, gi) =>
        group.children.map((item, ci) =>
          React.createElement(
            'button',
            {
              key: `${gi}-${ci}`,
              type: 'button',
              disabled: item.disabled,
              onClick: item.onClick
            },
            item.label
          )
        )
      )
    )
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { disableMarketplace: false } })
}));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({
    onClick,
    'aria-label': ariaLabel,
    'aria-disabled': disabled
  }: Pick<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'onClick' | 'aria-label' | 'aria-disabled'
  >) =>
    React.createElement('button', { onClick, 'aria-label': ariaLabel, disabled: disabled === true })
}));
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({
  default: ({ placeholder }: { placeholder?: string }) =>
    React.createElement('input', { placeholder })
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({
    isDisabled,
    'aria-label': ariaLabel
  }: {
    isDisabled?: boolean;
    'aria-label'?: string;
  }) => React.createElement('select', { disabled: isDisabled, 'aria-label': ariaLabel })
}));
vi.mock('@fastgpt/web/components/common/MySelect/MultipleRowSelect', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: React.PropsWithChildren) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children }: React.PropsWithChildren) => React.createElement('span', null, children)
}));
vi.mock('@fastgpt/web/components/common/TagFilter', () => ({
  SingleSelectFilter: ({ title }: { title: string }) => React.createElement('button', null, title)
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => {
  type LayoutOptions = { headerTableWidth: string };
  type LayoutProps = {
    bodyRef?: React.Ref<HTMLDivElement>;
    renderHeader?: (options: LayoutOptions) => React.ReactNode;
    renderBody: (options: LayoutOptions) => React.ReactNode;
  };

  const FixedTableLayout = ({ bodyRef, renderHeader, renderBody }: LayoutProps) => {
    const options = { headerTableWidth: '100%' };
    return React.createElement(
      'div',
      null,
      renderHeader?.(options),
      React.createElement(
        'div',
        { ref: bodyRef, 'data-testid': 'virtual-list' },
        renderBody(options)
      )
    );
  };

  return { FixedTableLayout };
});
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, options?: { count?: number; max?: number }) =>
      options ? `${key}: ${options.count ?? options.max}` : key
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: apiMocks.toast })
}));
vi.mock('@/pageComponents/model/ModelChannelModal', () => {
  const MockModelChannelSelector = ({
    channelType,
    onChange
  }: {
    channelType: string;
    onChange: (channelIds: number[]) => void;
  }) =>
    React.createElement(
      'button',
      { onClick: () => onChange([1]), 'data-channel-type': channelType },
      'choose channel'
    );
  MockModelChannelSelector.displayName = 'MockModelChannelSelector';
  return { ModelChannelSelector: MockModelChannelSelector };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, title }: React.PropsWithChildren<{ title: React.ReactNode }>) =>
    React.createElement(
      'section',
      { role: 'dialog' },
      React.createElement('h2', null, title),
      children
    )
}));
vi.mock('@/web/core/ai/model/api', () => apiMocks);
vi.mock('@/pageComponents/model/useModelChannelTest', () => ({
  useModelChannelTest: ({ channelType }: { channelType: string }) => ({
    testingChannelIds: new Set<number>(),
    testModelChannel: (channelId: number) => apiMocks.testModelChannel({ channelId, channelType })
  })
}));

let dom: JSDOM;
let host: HTMLDivElement;
let root: import('react-dom/client').Root;
let createRoot: typeof import('react-dom/client').createRoot;
let ImportResultsStep: typeof import('@/pageComponents/model/ImportModelFromChannelModal/ImportResultsStep').default;
let ImportModelFromChannelModal: typeof import('@/pageComponents/model/ImportModelFromChannelModal').default;

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  for (const key of [
    'window',
    'document',
    'Element',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'FileList',
    'Blob',
    'Event',
    'FocusEvent',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame'
  ] as const) {
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('React', React);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {}
  }));
  ({ createRoot } = await import('react-dom/client'));
  ({ default: ImportResultsStep } =
    await import('@/pageComponents/model/ImportModelFromChannelModal/ImportResultsStep'));
  ({ default: ImportModelFromChannelModal } =
    await import('@/pageComponents/model/ImportModelFromChannelModal'));
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.getModelPresetStatus.mockResolvedValue({
    updatedAt: '2026-12-29T03:15:00.000Z',
    modelCount: 248,
    providerCount: 38,
    marketplaceEnabled: true,
    marketplaceReachable: true
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const flush = async () => new Promise<void>((resolve) => window.setTimeout(resolve, 0));

describe('ImportModelFromChannelModal', () => {
  it('warns only when trying to select more than 100 models', async () => {
    const template: AIModelDocumentDataType = {
      model: 'preset',
      name: 'Preset',
      provider: 'openai',
      scope: ModelScopeEnum.team,
      type: ModelTypeEnum.llm,
      config: { maxContext: 1000, maxResponse: 100, quoteMaxToken: 800 }
    };
    apiMocks.getImportPreviewFromChannel.mockResolvedValue({
      items: Array.from({ length: 101 }, (_, index) => ({
        providerModelSlug: `upstream-model-${index}`,
        candidate: {
          category: 'template',
          template: { type: ModelTypeEnum.llm, model: 'preset' },
          modelData: template
        }
      }))
    });
    apiMocks.getModelTemplates.mockResolvedValue({ models: [] });
    const getButton = (text: string) =>
      [...host.querySelectorAll('button')].find((button) => button.textContent === text)!;

    await act(async () => {
      root.render(
        React.createElement(ImportModelFromChannelModal, {
          channelType: 'team',
          channels: [],
          installedModels: [],
          providers: [],
          createModelData: () => template,
          onSuccess: async () => {},
          onClose: () => {}
        })
      );
    });
    await act(async () => getButton('choose channel').click());
    await act(async () => {
      getButton('config_model:next_step').click();
      await flush();
    });
    const scrollContainer = host.querySelector<HTMLDivElement>('[data-testid="virtual-list"]')!;
    Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 10_000 });
    await act(async () => {
      scrollContainer.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });

    const checkboxes = [
      ...host.querySelectorAll<HTMLInputElement>(
        'input[aria-label^="config_model:channel_import_model upstream-model-"]'
      )
    ];
    expect(checkboxes).toHaveLength(101);
    await act(async () => checkboxes.slice(0, 100).forEach((checkbox) => checkbox.click()));
    expect(getButton('config_model:next_step').disabled).toBe(false);
    expect(apiMocks.toast).not.toHaveBeenCalled();
    await act(async () => checkboxes[100].click());
    expect(checkboxes[100].checked).toBe(false);
    expect(getButton('config_model:next_step').disabled).toBe(false);
    expect(apiMocks.toast).toHaveBeenCalledExactlyOnceWith({
      status: 'warning',
      title: 'config_model:channel_import_selection_limit: 100'
    });

    await act(async () => checkboxes[0].click());
    await act(async () => checkboxes[100].click());
    expect(checkboxes[100].checked).toBe(true);
    expect(apiMocks.toast).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      title: 'shows an unsupported message with a back action',
      error: {
        message: 'model catalog is unsupported',
        statusText: ModelErrEnum.channelCatalogUnsupported
      },
      messageKey: 'model catalog is unsupported',
      buttonKey: 'common:back'
    },
    {
      title: 'keeps other load errors retryable',
      error: { message: 'upstream unavailable', status: 502 },
      messageKey: 'upstream unavailable',
      buttonKey: 'config_model:channel_import_retry'
    }
  ])('$title', async ({ error, messageKey, buttonKey }) => {
    apiMocks.getImportPreviewFromChannel.mockRejectedValue(error);
    const onClose = vi.fn();
    const props = {
      channelType: 'system' as const,
      channels: [],
      installedModels: [],
      providers: [],
      createModelData: () => ({}) as AIModelDocumentDataType,
      onSuccess: vi.fn(async () => undefined),
      onClose
    };
    const getButton = (text: string) =>
      [...host.querySelectorAll('button')].find(
        (button) => button.textContent === text && !button.closest('[hidden]')
      )!;

    await act(async () => {
      root.render(React.createElement(ImportModelFromChannelModal, props));
      await flush();
    });
    await act(async () => getButton('choose channel').click());
    await act(async () => {
      getButton('config_model:next_step').click();
      await flush();
    });

    expect(host.textContent).toContain(messageKey);
    expect(getButton(buttonKey)).not.toBeUndefined();
  });

  it.each(['system', 'team'] as const)('imports into %s scope', async (channelType) => {
    const scope = ModelScopeEnum[channelType];
    const installedModel = {
      modelId: 'installed-model-id',
      model: 'installed-model',
      name: 'Installed model',
      provider: 'openai',
      type: ModelTypeEnum.llm,
      scope,
      isActive: false
    } as ModelConfigListItem;
    const template: AIModelDocumentDataType = {
      model: 'preset',
      name: 'Preset',
      provider: 'openai',
      scope: ModelScopeEnum.system,
      type: ModelTypeEnum.llm,
      config: { maxContext: 1000, maxResponse: 100, quoteMaxToken: 800 }
    };
    apiMocks.getImportPreviewFromChannel.mockResolvedValue({
      items: [
        {
          providerModelSlug: installedModel.model,
          candidate: {
            category: 'template',
            template: { type: ModelTypeEnum.llm, model: 'preset' },
            modelData: template
          }
        },
        ...Array.from({ length: 120 }, (_, index) => ({
          providerModelSlug: `upstream-model-${index}`,
          candidate: {
            category: 'template',
            template: { type: ModelTypeEnum.llm, model: 'preset' },
            modelData: template
          }
        }))
      ]
    });
    apiMocks.getModelTemplates.mockResolvedValue({ models: [] });

    const props = {
      channelType,
      channels: [
        {
          id: 1,
          name: 'Import channel',
          status: 1,
          protocol: { name: { en: 'OpenAI', 'zh-CN': 'OpenAI' }, avatar: 'model/openai' }
        }
      ],
      installedModels: [installedModel],
      providers: [],
      createModelData: () => ({ ...template, scope }),
      onSuccess: vi.fn(() => new Promise<void>(() => {})),
      onClose: vi.fn(() => root.render(null))
    };
    const getButton = (text: string) =>
      [...host.querySelectorAll('button')].find(
        (button) => button.textContent === text && !button.closest('[hidden]')
      )!;
    const renderModal = async () => {
      await act(async () => {
        root.render(React.createElement(ImportModelFromChannelModal, props));
        await flush();
      });
    };

    await renderModal();
    const modal = host.querySelector('[role="dialog"]');
    expect(modal?.textContent).toContain('config_model:channel_import_import_step');
    expect(modal?.textContent).not.toContain('common:Cancel');
    expect(getButton('choose channel').dataset.channelType).toBe(channelType);
    await act(async () => getButton('choose channel').click());
    await act(async () => {
      getButton('config_model:next_step').click();
      await flush();
    });

    expect(host.querySelector('[role="dialog"]')).toBe(modal);
    expect(modal?.querySelector('h2')?.textContent).toBe('config_model:channel_import_import_step');
    const modalTitle = modal?.querySelector('h2 [tabindex="-1"]');
    expect(document.activeElement).toBe(modalTitle);
    const selectedCount = modal?.querySelector('[aria-live="polite"]');
    expect(selectedCount?.textContent).toBe('config_model:channel_import_selected_count: 0');
    const searchInput = modal?.querySelector(
      'input[placeholder="common:model.search_name_placeholder"]'
    );
    const toolbar = searchInput?.parentElement?.parentElement;
    expect(toolbar?.firstElementChild?.textContent).toBe(
      'config_model:channel_import_channel:Import channel'
    );
    if (channelType === 'system') {
      expect(toolbar?.querySelector('[data-testid="model-preset-menu"]')).not.toBeNull();
    } else {
      expect(toolbar?.querySelector('[data-testid="model-preset-menu"]')).toBeNull();
      expect(toolbar?.lastElementChild?.textContent).toBe('common:model.model_type');
    }
    expect(host.textContent).not.toContain('installed-model');
    const scrollContainer = host.querySelector<HTMLDivElement>('[data-testid="virtual-list"]')!;
    Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 64 });

    const firstRowCheckbox = host.querySelector<HTMLInputElement>(
      'input[aria-label="config_model:channel_import_model upstream-model-0"]'
    )!;
    const row = firstRowCheckbox.closest('tr')!;
    const testButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label="config_model:model.test_model"]'
    )!;
    await act(async () => row.cells[1].click());
    expect(firstRowCheckbox.checked).toBe(true);
    expect(selectedCount?.textContent).toBe('config_model:channel_import_selected_count: 1');
    await act(async () => {
      row
        .querySelector<HTMLInputElement>('input[aria-label^="config_model:model.active"]')
        ?.click();
      testButton.click();
    });
    expect(apiMocks.testModelChannel).toHaveBeenCalledExactlyOnceWith({
      channelId: 1,
      channelType
    });
    expect(firstRowCheckbox.checked).toBe(true);
    await act(async () => firstRowCheckbox.click());
    expect(firstRowCheckbox.checked).toBe(false);
    await act(async () => row.cells[1].click());

    await act(async () => {
      scrollContainer.scrollTop = 92 * 64.5;
      scrollContainer.dispatchEvent(new Event('scroll'));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    expect(scrollContainer.textContent).not.toContain('upstream-model-0');

    await act(async () => getButton('config_model:next_step').click());
    expect(host.querySelector('[role="dialog"]')).toBe(modal);
    expect(getButton('common:Confirm')).toBeDefined();
    await act(async () => getButton('config_model:previous_step').click());
    expect(document.activeElement).toBe(modalTitle);
    expect(apiMocks.getImportPreviewFromChannel).toHaveBeenCalledExactlyOnceWith({
      channelId: 1,
      channelType
    });
    expect(apiMocks.getModelTemplates).toHaveBeenCalledExactlyOnceWith({ channelType });
    expect(host.textContent).toContain('config_model:channel_import_selected_count: 1');

    apiMocks.postImportModelsFromChannel.mockResolvedValueOnce({
      results: [
        {
          model: 'upstream-model-0',
          status: 'success',
          modelId: 'created'
        }
      ]
    });
    await act(async () => getButton('config_model:next_step').click());
    await act(async () => getButton('common:Confirm').click());
    expect(apiMocks.postImportModelsFromChannel).toHaveBeenCalledWith({
      channelId: 1,
      channelType,
      models: [{ ...template, scope, model: 'upstream-model-0', isActive: false }]
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(props.onSuccess).toHaveBeenCalledOnce();
    expect(apiMocks.toast).toHaveBeenCalledExactlyOnceWith({
      status: 'success',
      title: 'common:import_success'
    });
  });

  it('preserves user selections and auto-fills newly matched presets after preset sync in system scope', async () => {
    const matchedTemplate: AIModelDocumentDataType = {
      model: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      provider: 'OpenAI',
      scope: ModelScopeEnum.system,
      type: ModelTypeEnum.llm,
      config: { maxContext: 1050000, maxResponse: 32000, quoteMaxToken: 100000 }
    };

    apiMocks.getImportPreviewFromChannel
      .mockResolvedValueOnce({
        items: [
          {
            providerModelSlug: 'gpt-6.3-astra',
            candidate: {
              category: 'blank',
              modelData: {
                provider: 'OpenAI',
                type: ModelTypeEnum.llm
              }
            }
          }
        ]
      })
      .mockResolvedValueOnce({
        items: [
          {
            providerModelSlug: 'gpt-6.3-astra',
            candidate: {
              category: 'template',
              template: { type: ModelTypeEnum.llm, model: 'gpt-6.3-astra' },
              modelData: matchedTemplate
            }
          }
        ]
      });
    apiMocks.getModelTemplates
      .mockResolvedValueOnce({ models: [], providers: [] })
      .mockResolvedValueOnce({
        models: [matchedTemplate],
        providers: [
          {
            provider: 'OpenAI',
            value: { en: 'OpenAI', 'zh-CN': 'OpenAI' },
            avatar: 'model/openai'
          }
        ]
      });
    apiMocks.postSyncModelPresets.mockResolvedValue({
      status: 'updated',
      updatedProviders: ['OpenAI'],
      modelCount: 249,
      providerCount: 38,
      updatedAt: '2026-12-29T04:00:00.000Z'
    });
    apiMocks.postImportModelsFromChannel.mockResolvedValue({
      results: [{ model: 'gpt-6.3-astra', status: 'success', modelId: 'created-astra' }]
    });

    const props = {
      channelType: 'system' as const,
      channels: [
        {
          id: 1,
          name: 'OpenAI Channel',
          status: 1,
          protocol: { name: { en: 'OpenAI', 'zh-CN': 'OpenAI' }, avatar: 'model/openai' }
        }
      ],
      installedModels: [],
      providers: [],
      createModelData: (): AIModelDocumentDataType => ({
        model: '',
        name: '',
        provider: '',
        scope: ModelScopeEnum.system,
        type: ModelTypeEnum.llm,
        config: { maxContext: 64000, maxResponse: 16000, quoteMaxToken: 64000 }
      }),
      onSuccess: vi.fn(async () => undefined),
      onClose: vi.fn()
    };
    const getButton = (text: string) =>
      [...host.querySelectorAll('button')].find(
        (button) => button.textContent === text && !button.closest('[hidden]')
      )!;

    await act(async () => {
      root.render(React.createElement(ImportModelFromChannelModal, props));
      await flush();
    });
    await act(async () => getButton('choose channel').click());
    await act(async () => {
      getButton('config_model:next_step').click();
      await flush();
    });

    // User checks the blank row and turns active off BEFORE syncing presets
    const rowCheckbox = host.querySelector<HTMLInputElement>(
      'input[aria-label="config_model:channel_import_model gpt-6.3-astra"]'
    )!;
    const rowActiveSwitch = host.querySelector<HTMLInputElement>(
      'input[aria-label="config_model:model.active gpt-6.3-astra"]'
    )!;
    await act(async () => {
      rowCheckbox.click();
      rowActiveSwitch.click();
    });
    expect(rowCheckbox.checked).toBe(true);
    expect(rowActiveSwitch.checked).toBe(false);

    // Click "Sync from Marketplace" inside ModelPresetMenu
    const syncButton = getButton('config_model:model_preset_sync_from_marketplace');
    await act(async () => {
      syncButton.click();
      await flush();
    });

    expect(apiMocks.postSyncModelPresets).toHaveBeenCalledTimes(1);
    expect(apiMocks.getImportPreviewFromChannel).toHaveBeenCalledTimes(2);
    expect(apiMocks.getModelTemplates).toHaveBeenCalledTimes(2);
    // Selection and manual active toggle MUST remain preserved
    expect(rowCheckbox.checked).toBe(true);
    expect(rowActiveSwitch.checked).toBe(false);

    // Submitting now uses the newly matched preset template while keeping isActive: false
    await act(async () => getButton('config_model:next_step').click());
    await act(async () => getButton('common:Confirm').click());
    expect(apiMocks.postImportModelsFromChannel).toHaveBeenCalledWith({
      channelId: 1,
      channelType: 'system',
      models: [{ ...matchedTemplate, isActive: false }]
    });
  });
});

const createResultModel = (model: string): AIModelDocumentDataType => ({
  model,
  name: model,
  provider: 'openai',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  config: { maxContext: 1000, maxResponse: 100, quoteMaxToken: 800 }
});

describe('ImportResultsStep', () => {
  it('renders the initial result row on mount', async () => {
    const model = 'upstream-model';
    const models = [createResultModel(model)];

    await act(async () => {
      root.render(
        React.createElement(ImportResultsStep, {
          channelId: 1,
          channelType: 'system',
          models,
          onSubmittingChange: vi.fn(),
          onPrevious: vi.fn(),
          onRefresh: vi.fn(async () => undefined),
          onImportSuccess: vi.fn()
        })
      );
      await flush();
    });

    expect(host.textContent).toContain(model);
    expect([...host.querySelectorAll('th')].map((header) => header.textContent)).toEqual([
      'config_model:channel_import_model',
      'config_model:channel_import_result'
    ]);
  });

  it.each([undefined, 'persisted-model-id'])(
    'refreshes after a failed import when a model was created (%s)',
    async (modelId) => {
      const model = 'upstream-model';
      const models = [createResultModel(model)];
      const onRefresh = vi.fn(async () => undefined);
      apiMocks.postImportModelsFromChannel.mockResolvedValue({
        results: [
          {
            status: 'failed',
            model,
            modelId,
            error: 'Channel binding failed'
          }
        ]
      });
      await act(async () => {
        root.render(
          React.createElement(ImportResultsStep, {
            channelId: 1,
            channelType: 'system',
            models,
            onSubmittingChange: vi.fn(),
            onPrevious: vi.fn(),
            onRefresh,
            onImportSuccess: vi.fn()
          })
        );
      });
      const applyButton = [...host.querySelectorAll('button')].find(
        (button) => button.textContent === 'common:Confirm'
      )!;
      await act(async () => applyButton.click());

      expect(onRefresh).toHaveBeenCalledTimes(modelId ? 1 : 0);
      expect(host.textContent).toContain('config_model:channel_import_result_failed');
      expect(host.textContent).toContain('Channel binding failed');
    }
  );

  it.each([
    {
      error: undefined,
      response: {
        results: [
          {
            status: 'unknown',
            model: 'upstream-model',
            modelId: 'created',
            error: 'connection interrupted'
          }
        ]
      },
      expected: ['config_model:channel_import_result_unknown', 'connection interrupted']
    },
    {
      error: undefined,
      response: {
        results: [
          {
            status: 'success',
            model: 'second-model',
            modelId: 'created'
          }
        ]
      },
      expected: [
        'config_model:channel_import_result_unknown',
        'config_model:channel_import_result_success'
      ]
    },
    {
      error: new Error('ECONNRESET'),
      response: undefined,
      expected: ['config_model:channel_import_result_unknown', 'ECONNRESET']
    },
    {
      error: undefined,
      response: {
        results: [
          {
            status: 'failed',
            model: 'upstream-model',
            error: ModelErrEnum.channelModelMappingConflict
          },
          {
            status: 'success',
            model: 'second-model',
            modelId: 'created'
          }
        ]
      },
      expected: [
        'config_model:channel_import_result_failed',
        'config_model:channel_import_mapping_conflict'
      ]
    }
  ])(
    'keeps the results open when some outcomes fail or are unknown',
    async ({ error, response, expected }) => {
      const models = ['upstream-model', 'second-model'].map(createResultModel);
      const onImportSuccess = vi.fn();
      if (error) apiMocks.postImportModelsFromChannel.mockRejectedValueOnce(error);
      else apiMocks.postImportModelsFromChannel.mockResolvedValueOnce(response);

      await act(async () =>
        root.render(
          React.createElement(ImportResultsStep, {
            channelId: 1,
            channelType: 'system',
            models,
            onSubmittingChange: vi.fn(),
            onPrevious: vi.fn(),
            onRefresh: vi.fn(async () => undefined),
            onImportSuccess
          })
        )
      );
      const button = [...host.querySelectorAll('button')].find(
        (button) => button.textContent === 'common:Confirm'
      );
      await act(async () => button?.click());

      expect(apiMocks.postImportModelsFromChannel).toHaveBeenCalledOnce();
      expect(onImportSuccess).not.toHaveBeenCalled();
      for (const text of expected) expect(host.textContent).toContain(text);
    }
  );
});
