import { ChakraProvider } from '@chakra-ui/react';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { MyModelItemSchema, type MyModelItemType } from '@fastgpt/global/openapi/core/ai/model/api';
import configModelZhCN from '@fastgpt/web/i18n/zh-CN/config_model.json';
import { getModelTestDefaults } from '@test/modelCache';
import PersonalModelReplaceModal from '@/pageComponents/model/PersonalModelReplaceModal';
import type {
  GetModelIssuesResponse,
  ModelIssueCategory,
  ModelIssueResourceItem
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getModelIssues, postReplacePersonalModelReferences } from '@/web/core/ai/model/api';
import { getReferencedApps } from '@/web/core/app/api/app';
import { getDatasetsV2 } from '@/web/core/dataset/api';

vi.mock('@/web/core/ai/model/api', () => ({
  getModelIssues: vi.fn(),
  postReplacePersonalModelReferences: vi.fn()
}));
vi.mock('@/web/core/app/api/app', () => ({ getReferencedApps: vi.fn() }));
vi.mock('@/web/core/dataset/api', () => ({ getDatasetsV2: vi.fn() }));
vi.mock('@/components/Select/AIModelSelector', () => ({
  default: ({
    value,
    isDisabled,
    modelType,
    filterModel,
    onChange
  }: {
    value?: string;
    isDisabled?: boolean;
    modelType: ModelTypeEnum;
    filterModel: (model: MyModelItemType) => boolean;
    onChange: (to: string) => void;
  }) => {
    const { llm, embedding } = getModelTestDefaults();
    const model = modelType === ModelTypeEnum.embedding ? embedding : llm;
    const offersUpcoming =
      model &&
      filterModel(
        MyModelItemSchema.parse({
          ...model,
          tmbId: undefined,
          modelId: `retiring-${modelType}`,
          isUpcomingDeprecation: true
        })
      );
    return React.createElement(
      'button',
      {
        disabled: isDisabled,
        'data-offers-upcoming': String(Boolean(offersUpcoming)),
        onClick: () => onChange('replacement')
      },
      value ?? 'Select target'
    );
  }
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children, footer)
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
const { openConfirm } = vi.hoisted(() => ({
  openConfirm: vi.fn<({ onConfirm }: { onConfirm: () => void }) => () => void>()
}));

vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm, ConfirmModal: () => null })
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => {
      if (key === 'config_model:replace_modal_title') return configModelZhCN.replace_modal_title;
      if (key === 'config_model:personal_related_app_count') return `${key} ${options?.count}`;
      return key;
    }
  })
}));
let dom: JSDOM;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let reachListEnd: (() => void) | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  openConfirm.mockReturnValue(() => {});
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
    url: 'https://fastgpt.example.com'
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('self', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('localStorage', dom.window.localStorage);
  vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame);
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private endCallback?: () => void;
      constructor(
        private readonly onIntersection: (entries: { isIntersecting: boolean }[]) => void
      ) {}
      observe(element: Element) {
        if (element.tagName !== 'DIV' || element.getAttribute('aria-hidden') !== 'true') return;
        this.endCallback = () => this.onIntersection([{ isIntersecting: true }]);
        reachListEnd = this.endCallback;
      }
      disconnect() {
        if (reachListEnd === this.endCallback) reachListEnd = undefined;
      }
    }
  );
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  dom.window.close();
  vi.unstubAllGlobals();
});

const renderModal = (category: ModelIssueCategory = 'dataset', onClose: () => void = vi.fn()) =>
  act(async () =>
    root.render(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(
          QueryClientProvider,
          { client },
          React.createElement(PersonalModelReplaceModal, {
            category,
            teamId: 'team',
            onClose,
            onReplaced: vi.fn()
          })
        )
      )
    )
  );

const click = (element: HTMLElement) => act(async () => element.click());

const getButton = (label: string) => {
  const button = [...dom.window.document.querySelectorAll('button')].find(
    (button) => button.textContent === label
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button;
};

const waitForModal = (assert: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {});
    assert();
  });

it('opens related apps only for an owned dataset with a positive count', async () => {
  const owned = '695acdbc5555957b22815601';
  const managed = '695acdbc5555957b22815602';
  const unused = '695acdbc5555957b22815604';
  const appId = '695acdbc5555957b22815605';
  const issue = { modelId: 'llm', slot: 'agent', status: 'disabled' } as const;
  vi.mocked(getModelIssues).mockResolvedValue({
    total: 3,
    resources: [
      {
        id: owned,
        parentId: '695acdbc5555957b22815603',
        name: 'Owned dataset',
        type: 'dataset',
        issues: [
          { modelId: 'image', slot: 'vlm', status: 'upcoming_deprecation', name: 'Upcoming model' },
          { ...issue, name: 'Disabled model' },
          { modelId: 'deleted', slot: 'embedding', status: 'invalid', name: 'Deleted model' }
        ]
      },
      { id: managed, name: 'Managed dataset', type: 'dataset', issues: [issue] },
      { id: unused, name: 'Unused dataset', type: 'dataset', issues: [issue] }
    ],
    models: [],
    embeddingDatasetCount: 0
  });
  vi.mocked(getDatasetsV2, { partial: true, deep: true }).mockResolvedValue({
    total: 3,
    list: [{ _id: owned, appCount: 22 }, { _id: managed }, { _id: unused, appCount: 0 }]
  });
  const app = {
    _id: appId,
    name: 'Support assistant',
    intro: '',
    tmbId: '695acdbc5555957b22815606',
    type: AppTypeEnum.workflow,
    updateTime: new Date(),
    publishedVersionName: 'Production v3'
  };
  vi.mocked(getReferencedApps).mockResolvedValue({
    hiddenApps: [],
    hiddenCount: 1,
    total: 21,
    list: [
      app,
      ...Array.from({ length: 19 }, (_, index) => ({
        ...app,
        _id: (index + 1).toString(16).padStart(24, '0'),
        name: `Related app ${index + 1}`,
        publishedVersionName: 'config_model:replace_modal_title'
      }))
    ]
  });

  const appLinks = () =>
    Array.from(dom.window.document.querySelectorAll('section button')).filter((button) =>
      button.textContent?.includes('personal_related_app_count')
    );

  await renderModal();
  await waitForModal(() => {
    expect(getDatasetsV2).toHaveBeenCalled();
    expect(appLinks()).toHaveLength(1);
  });
  expect(getDatasetsV2).toHaveBeenCalledWith({
    datasetIds: [owned, managed, unused],
    withAppCount: true
  });
  const [link] = appLinks();
  const zeroCount = Array.from(dom.window.document.querySelectorAll('section span')).find(
    (span) => span.textContent === 'config_model:personal_related_app_count 0'
  );
  expect(zeroCount?.closest('section')?.textContent).toContain('Unused dataset');
  await act(async () =>
    zeroCount?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  );
  expect(getReferencedApps).not.toHaveBeenCalled();

  const resource = link.closest('section');
  expect(resource?.textContent).toContain('Owned dataset');
  expect(resource?.textContent).toMatch(/Deleted model.*Disabled model.*Upcoming model/);
  expect(resource?.textContent).not.toMatch(/personal_(agent|vlm|embedding)_slot/);
  await act(async () => link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
  expect(getReferencedApps).toHaveBeenCalledExactlyOnceWith(
    { resourceType: 'dataset', resourceId: owned, offset: 0, pageSize: 20 },
    expect.any(AbortController)
  );
  const table = dom.window.document.querySelector('table');
  expect(Array.from(table?.querySelectorAll('th') ?? [], (cell) => cell.textContent)).toEqual([
    'chat:all_apps.title',
    'common:Version',
    'common:Action'
  ]);
  const cells = table?.tBodies[0]?.rows[0]?.cells;
  expect(cells).toHaveLength(3);
  expect(cells?.[0]?.querySelector('p')?.textContent).toBe('Support assistant');
  expect(cells?.[1]?.textContent).toBe('Production v3');
  expect(table?.tBodies[0]?.rows[1]?.cells[1]?.textContent).toBe('模型替换');
  const view = table?.querySelector('a');
  expect(view?.textContent).toBe('config_model:personal_view');
  expect(view?.getAttribute('href')).toBe(`/app/detail?appId=${appId}&version=published`);
  expect(dom.window.document.body.textContent).toContain('common:related_apps_hidden');
  expect(table?.parentElement?.textContent).not.toContain('common:request_more');
});

const firstId = '000000000000000000000011';
const secondId = '000000000000000000000012';
const agentIssue = { modelId: 'llm', slot: 'agent', status: 'disabled' } as const;

const issuePage = ({
  id,
  issues
}: Pick<ModelIssueResourceItem, 'id' | 'issues'>): GetModelIssuesResponse => ({
  total: 31,
  resources: [{ id, name: id, type: 'dataset', issues }],
  models: [],
  embeddingDatasetCount: 0
});

const submitLabel = 'config_model:replace_action';
const selectLabel = 'Select target';

it('translates the version subtitle after publishing a partial app replacement', async () => {
  const replaced = {
    modelId: 'replaced-model',
    name: 'Replaced model',
    status: 'disabled',
    type: ModelTypeEnum.llm
  } as const;
  const remaining = { ...replaced, modelId: 'remaining-model', name: 'Remaining model' };
  const app: ModelIssueResourceItem = {
    id: firstId,
    name: 'Support assistant',
    type: AppTypeEnum.workflow,
    publishedVersionName: 'Production v3',
    issues: [replaced, remaining]
  };
  const firstPage: GetModelIssuesResponse = {
    total: 1,
    resources: [app],
    models: [],
    embeddingDatasetCount: 0
  };
  vi.mocked(getModelIssues)
    .mockResolvedValueOnce(firstPage)
    .mockResolvedValue({
      ...firstPage,
      resources: [
        { ...app, publishedVersionName: 'config_model:replace_modal_title', issues: [remaining] }
      ]
    });
  vi.mocked(postReplacePersonalModelReferences).mockResolvedValue({ completed: true });
  const onClose = vi.fn();

  await renderModal('agent', onClose);
  const appRow = () =>
    Array.from(dom.window.document.querySelectorAll('section p'), (p) => p.textContent);
  await waitForModal(() => expect(appRow()).toContain('Production v3'));
  await click(getButton(selectLabel));
  await click(getButton('config_model:personal_publish'));

  await waitForModal(() => {
    expect(appRow()).toContain('Remaining model');
    expect(appRow()).not.toContain('Replaced model');
    expect(appRow()).toContain('模型替换');
  });
  expect(postReplacePersonalModelReferences).toHaveBeenCalledExactlyOnceWith({
    resourceType: 'app',
    items: [{ appId: firstId, replacements: [{ from: replaced.modelId, to: 'replacement' }] }]
  });
  expect(onClose).not.toHaveBeenCalled();
});

it('shows migrated deleted sources as disabled and offers retiring targets only for unusable sources', async () => {
  vi.mocked(getModelIssues).mockResolvedValue(
    issuePage({
      id: firstId,
      issues: [
        {
          modelId: '0000000000000000000000e1',
          name: 'Unavailable embedding model',
          slot: 'embedding',
          status: 'invalid'
        },
        { ...agentIssue, name: 'Disabled model' },
        {
          modelId: 'retiring-source',
          name: 'Retiring model',
          slot: 'vlm',
          status: 'upcoming_deprecation'
        }
      ]
    })
  );
  vi.mocked(getDatasetsV2, { partial: true, deep: true }).mockResolvedValue({ list: [], total: 0 });

  await renderModal();
  await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());

  const table = dom.window.document.querySelector('section');
  expect(table?.textContent).toContain('config_model:personal_model_deleted');
  expect(table?.textContent).not.toContain('Unavailable embedding model');
  expect(table?.textContent?.match(/config_model:replace_inactive/g)).toHaveLength(2);
  expect(table?.textContent).not.toContain('config_model:personal_model_deleted_label');
  expect(
    Array.from(table?.querySelectorAll('[data-offers-upcoming]') ?? [], (button) =>
      button.getAttribute('data-offers-upcoming')
    )
  ).toEqual(['true', 'true', 'false']);
});

it.each([false, true])(
  'cancels an open embedding replacement when total reaches zero (reuse empty page: %s)',
  async (reuseEmptyPage) => {
    const embeddingIssue = { ...agentIssue, modelId: 'embedding', slot: 'embedding' } as const;
    const firstPage = { ...issuePage({ id: firstId, issues: [embeddingIssue] }), total: 1 };
    const emptyPage = { ...firstPage, resources: [] };
    const queryKey = ['modelIssues', 'team', 'dataset', 'list'];
    vi.mocked(getModelIssues).mockResolvedValue(firstPage);
    vi.mocked(getDatasetsV2, { partial: true }).mockResolvedValue({ list: [], total: 0 });
    vi.mocked(postReplacePersonalModelReferences).mockResolvedValue({ completed: true });

    await renderModal();
    await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());
    await click(getButton(selectLabel));
    await click(getButton(submitLabel));
    expect(openConfirm).toHaveBeenCalledTimes(1);
    const [{ onConfirm }] = openConfirm.mock.calls[0];

    const refresh = async (result: GetModelIssuesResponse) => {
      vi.mocked(getModelIssues).mockResolvedValue(result);
      await act(async () => {
        await client.refetchQueries({ queryKey, exact: true });
        // Flush the queued observer notification even when the empty page looks identical.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    };
    if (reuseEmptyPage) {
      await refresh(emptyPage);
      await waitForModal(() => expect(dom.window.document.querySelector('section')).toBeNull());
      expect(getButton(submitLabel).disabled).toBe(true);
    }

    const previousResources =
      client.getQueryData<InfiniteData<GetModelIssuesResponse>>(queryKey)?.pages[0]?.resources;
    await refresh({ ...emptyPage, total: 0 });
    await waitForModal(() => expect(dom.window.document.querySelector('section')).toBeNull());
    if (reuseEmptyPage) {
      expect(
        client.getQueryData<InfiniteData<GetModelIssuesResponse>>(queryKey)?.pages[0]?.resources
      ).toBe(previousResources);
    }

    await act(async () => onConfirm());
    expect(postReplacePersonalModelReferences).not.toHaveBeenCalled();
    expect(getButton(submitLabel).disabled).toBe(true);

    await refresh(firstPage);
    await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());
    expect(getButton(submitLabel).disabled).toBe(true);
  }
);

it.each([
  { field: 'status', issue: { ...agentIssue, status: UNKNOWN_ENUM_VALUE } },
  { field: 'slot', issue: { ...agentIssue, slot: undefined } }
])(
  'appends the next page, drops a refreshed unknown $field and submits the other selection',
  async ({ issue }) => {
    const firstPage = issuePage({ id: firstId, issues: [agentIssue] });
    const secondPage = issuePage({
      id: secondId,
      issues: [{ ...agentIssue, modelId: 'other-llm' }]
    });
    let currentFirstPage = firstPage;
    vi.mocked(getModelIssues).mockImplementation(async ({ pageNum }) =>
      pageNum === 1 ? currentFirstPage : secondPage
    );
    vi.mocked(getDatasetsV2, { partial: true }).mockResolvedValue({ list: [], total: 0 });
    vi.mocked(postReplacePersonalModelReferences).mockResolvedValue({ completed: true });

    await renderModal();
    await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());
    await click(getButton(selectLabel));
    expect(getModelIssues).toHaveBeenCalledTimes(1);
    expect(dom.window.document.body.textContent).not.toMatch(/personal_(next|prev)_page/);
    expect(reachListEnd).toBeDefined();
    await act(async () => reachListEnd?.());
    await waitForModal(() =>
      expect(dom.window.document.querySelectorAll('section')).toHaveLength(2)
    );
    expect(dom.window.document.querySelector('section')?.textContent).toContain('replacement');
    expect(getModelIssues).toHaveBeenLastCalledWith({
      category: 'dataset',
      pageNum: 2,
      pageSize: 30,
      withResourceDetails: true
    });
    await click(getButton(selectLabel));

    currentFirstPage = issuePage({ id: firstId, issues: [issue] });
    await act(async () => {
      await client.refetchQueries({ queryKey: ['modelIssues', 'team', 'dataset', 'list'] });
    });
    await waitForModal(() => {
      expect(dom.window.document.querySelector('section')?.textContent).toContain(firstId);
      expect(dom.window.document.querySelector('section')?.querySelectorAll('button').length).toBe(
        0
      );
    });

    await click(getButton(submitLabel));
    await waitForModal(() =>
      expect(postReplacePersonalModelReferences).toHaveBeenCalledExactlyOnceWith({
        resourceType: 'dataset',
        items: [
          {
            datasetId: secondId,
            replacements: [{ from: 'other-llm', to: 'replacement', slot: 'agent' }]
          }
        ]
      })
    );
  }
);

it.each([
  { scenario: 'keeps a valid mapping', otherIssues: [agentIssue] },
  { scenario: 'has no valid mappings', otherIssues: [] }
])(
  'revalidates an open embedding confirmation after refresh $scenario',
  async ({ otherIssues }) => {
    const embeddingIssue = { ...agentIssue, modelId: 'embedding', slot: 'embedding' } as const;
    const firstPage = issuePage({ id: firstId, issues: [embeddingIssue, ...otherIssues] });
    vi.mocked(getModelIssues).mockResolvedValue(firstPage);
    vi.mocked(getDatasetsV2, { partial: true }).mockResolvedValue({ list: [], total: 0 });
    vi.mocked(postReplacePersonalModelReferences).mockResolvedValue({ completed: true });

    await renderModal();
    await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());
    await click(getButton(selectLabel));
    if (otherIssues.length > 0) await click(getButton(selectLabel));
    await click(getButton(submitLabel));
    expect(openConfirm).toHaveBeenCalledTimes(1);
    const [{ onConfirm }] = openConfirm.mock.calls[0];

    const queryKey = ['modelIssues', 'team', 'dataset', 'list'];
    const refreshedPage = issuePage({
      id: firstId,
      issues: [{ ...embeddingIssue, status: UNKNOWN_ENUM_VALUE }, ...otherIssues]
    });
    const refresh = async (result: GetModelIssuesResponse) => {
      vi.mocked(getModelIssues).mockResolvedValue(result);
      await act(async () => {
        await client.refetchQueries({ queryKey, exact: true });
      });
    };
    await refresh(refreshedPage);
    await waitForModal(() =>
      expect(dom.window.document.querySelectorAll('section button')).toHaveLength(
        otherIssues.length
      )
    );

    await act(async () => onConfirm());
    if (otherIssues.length > 0) {
      await waitForModal(() =>
        expect(postReplacePersonalModelReferences).toHaveBeenCalledExactlyOnceWith({
          resourceType: 'dataset',
          items: [
            {
              datasetId: firstId,
              replacements: [{ from: 'llm', to: 'replacement', slot: 'agent' }]
            }
          ]
        })
      );
    } else {
      expect(postReplacePersonalModelReferences).not.toHaveBeenCalled();
      expect(getButton(submitLabel).disabled).toBe(true);

      await refresh(firstPage);
      await waitForModal(() => expect(getButton(selectLabel)).toBeTruthy());
      expect(getButton(submitLabel).disabled).toBe(true);
    }
  }
);
