import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DatasetSearchModeEnum,
  DatasetTagFilterLogicEnum
} from '@fastgpt/global/core/dataset/constants';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const mocks = vi.hoisted(() => ({
  selectAiModel: vi.fn(),
  modalProps: undefined as Record<string, unknown> | undefined,
  tagFilterRowsProps: undefined as Record<string, unknown> | undefined,
  llmModels: [] as { modelId: string; model: string; name: string }[],
  defaultModelId: undefined as string | undefined,
  defaultRerankId: undefined as string | undefined,
  rerankToggle: undefined as ((event: { target: { checked: boolean } }) => void) | undefined,
  tab: 'searchMode',
  setTab: vi.fn(),
  toggle: undefined as ((event: { target: { checked: boolean } }) => void) | undefined,
  toast: vi.fn(),
  nodeInputSelectProps: undefined as
    | {
        selectedType?: string;
        onChange?: (type: string) => void;
      }
    | undefined,
  completeDisabled: undefined as boolean | undefined,
  complete: undefined as (() => void) | undefined
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) =>
      initial === 'searchMode' ? [mocks.tab, mocks.setTab] : actual.useState(initial)
  };
});
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/components/core/workflow/NodeInputSelect', () => ({
  default: (props: { selectedType?: string; onChange?: (type: string) => void }) => {
    mocks.nodeInputSelectProps = props;
    return null;
  }
}));

vi.mock('react-hook-form', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-hook-form')>();
  return {
    ...actual,
    useForm: (...args: Parameters<typeof actual.useForm>) => {
      const form = actual.useForm(...args);
      // SSR harness 不执行挂载 effect；模拟已挂载表单，异步 handler 的 getValues 才读取最新字段。
      form.control._stateFlags.mount = true;
      return form;
    }
  };
});

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/web/core/ai/model/modelData', () => ({
  getModelDefault: vi.fn(async ({ modelType }) => {
    if (modelType === 'rerank') return { modelId: mocks.defaultRerankId ?? 'rerank-id' };
    return (
      mocks.llmModels.find((model) => model.modelId === mocks.defaultModelId) ?? mocks.llmModels[0]
    );
  })
}));
vi.mock('@/components/Select/AIModelSelector', () => ({
  default: (props: unknown) => {
    mocks.selectAiModel(props);
    return null;
  }
}));
vi.mock('@/components/common/Textarea/MyTextarea', () => ({ default: () => null }));
vi.mock('@/components/core/dataset/DatasetTagFilterRows', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/core/dataset/DatasetTagFilterRows')>();
  return {
    ...actual,
    default: (props: Record<string, unknown>) => {
      mocks.tagFilterRowsProps = props;
      return null;
    }
  };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({
    children,
    footer,
    ...rest
  }: {
    children: React.ReactNode;
    footer?: React.ReactNode;
  }) => {
    mocks.modalProps = rest;
    return React.createElement(React.Fragment, null, children, footer);
  }
}));
vi.mock('@chakra-ui/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chakra-ui/react')>();
  return {
    ...actual,
    Switch: ({ name, onChange }: { name?: string; onChange?: typeof mocks.toggle }) => {
      if (name === 'datasetSearchUsingExtensionQuery') mocks.toggle = onChange;
      if (name === 'usingReRank') mocks.rerankToggle = onChange;
      return null;
    },
    Button: ({
      children,
      onClick,
      isDisabled
    }: {
      children: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
    }) => {
      if (children === 'common:Done') {
        mocks.complete = onClick;
        mocks.completeDisabled = isDisabled;
      }
      return null;
    },
    ModalBody: ({ children }: { children: React.ReactNode }) => children,
    ModalFooter: ({ children }: { children: React.ReactNode }) => children
  };
});

import DatasetParamsModal, {
  formatDatasetParamsForSubmit,
  type DatasetParamsModalFormType
} from '@/components/core/app/DatasetParamsModal';

describe('DatasetParamsModal', () => {
  beforeEach(() => {
    mocks.selectAiModel.mockClear();
    mocks.modalProps = undefined;
    mocks.tagFilterRowsProps = undefined;
    mocks.llmModels = [];
    mocks.defaultModelId = undefined;
    mocks.defaultRerankId = undefined;
    mocks.rerankToggle = undefined;
    mocks.complete = undefined;
    mocks.completeDisabled = undefined;
    mocks.tab = 'searchMode';
    mocks.setTab.mockClear();
    mocks.toast.mockClear();
    mocks.toggle = undefined;
    mocks.nodeInputSelectProps = undefined;
  });

  it.each([undefined, 'second'])(
    'blocks an enabled empty model on confirmation instead of silently filling it (default=%s)',
    async (defaultModelId) => {
      mocks.llmModels = [
        { modelId: 'first', model: 'first-model', name: 'First' },
        { modelId: 'second', model: 'second-model', name: 'Second' }
      ];
      mocks.defaultModelId = defaultModelId;
      const onSuccess = vi.fn();
      const onClose = vi.fn();
      renderToStaticMarkup(
        React.createElement(DatasetParamsModal, {
          searchMode: DatasetSearchModeEnum.embedding,
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: '',
          onClose,
          onSuccess
        })
      );
      expect(mocks.completeDisabled).not.toBe(true);
      mocks.complete?.();
      await vi.waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith({
          status: 'warning',
          title: 'common:core.workflow.check.model_required_short'
        })
      );
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.setTab).toHaveBeenCalledWith('queryExtension');
    }
  );

  it('writes the default model when the user enables query extension and submits that ID', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'default-query-model';
    mocks.llmModels = [
      { modelId: 'first-query-model', model: 'first', name: 'First' },
      { modelId: 'default-query-model', model: 'default', name: 'Default' }
    ];
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: false,
        onClose,
        onSuccess
      })
    );
    expect(mocks.toggle).toBeDefined();
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: 'default-query-model'
        })
      )
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('preserves an existing nonempty model instead of replacing it with the default', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'default-query-model';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        datasetSearchExtensionModelId: 'selected-query-model',
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchExtensionModelId: 'selected-query-model'
        })
      )
    );
  });

  it.each([undefined, 'unavailable-default'])(
    'uses the first candidate when enabling without an available default (%s)',
    async (defaultModelId) => {
      mocks.tab = 'queryExtension';
      mocks.defaultModelId = defaultModelId;
      mocks.llmModels = [{ modelId: 'first-query-model', model: 'first', name: 'First' }];
      const onSuccess = vi.fn();
      renderToStaticMarkup(
        React.createElement(DatasetParamsModal, {
          searchMode: DatasetSearchModeEnum.embedding,
          datasetSearchUsingExtensionQuery: false,
          onClose: vi.fn(),
          onSuccess
        })
      );
      await mocks.toggle?.({ target: { checked: true } });
      mocks.complete?.();
      await vi.waitFor(() =>
        expect(onSuccess).toHaveBeenCalledWith(
          expect.objectContaining({
            datasetSearchUsingExtensionQuery: true,
            datasetSearchExtensionModelId: 'first-query-model'
          })
        )
      );
    }
  );

  it('does not fill an already-on empty query-extension selection on another checked event', async () => {
    mocks.tab = 'queryExtension';
    mocks.defaultModelId = 'first-query-model';
    mocks.llmModels = [{ modelId: 'first-query-model', model: 'first', name: 'First' }];
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalled());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('warns and keeps the modal open if enabling cannot find a default', async () => {
    mocks.tab = 'queryExtension';
    const onSuccess = vi.fn();
    const onClose = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: false,
        onClose,
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('allows confirmation without a model when query extension is disabled', async () => {
    mocks.tab = 'queryExtension';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        datasetSearchUsingExtensionQuery: true,
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.toggle?.({ target: { checked: false } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          datasetSearchUsingExtensionQuery: false
        })
      )
    );
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('uses the rerank model type for the rerank selector', () => {
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankModelId: 'rerank-id',
        rerankWeight: 0.5,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: 'rerank-id'
      })
    );
  });

  it('does not fill an already enabled empty rerank model when opening the modal', () => {
    mocks.defaultRerankId = 'rerank-id';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: undefined
      })
    );
  });

  it('preserves a saved legacy rerank selection without replacing it with a default', () => {
    mocks.defaultRerankId = 'other-default';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: true,
        rerankModel: 'rerank-model',
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(mocks.selectAiModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelType: ModelTypeEnum.rerank,
        value: 'rerank-model'
      })
    );
  });

  it('writes and submits the default only when rerank is switched on', async () => {
    mocks.defaultRerankId = 'rerank-id';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        onClose: vi.fn(),
        onSuccess
      })
    );
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: false, rerankModelId: undefined })
      )
    );
    onSuccess.mockClear();
    await mocks.rerankToggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: true, rerankModelId: 'rerank-id' })
      )
    );
  });

  it('preserves a nonempty rerank selection when toggling the feature', async () => {
    mocks.defaultRerankId = 'rerank-id';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        rerankModelId: 'saved-id',
        onClose: vi.fn(),
        onSuccess
      })
    );
    await mocks.rerankToggle?.({ target: { checked: true } });
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ usingReRank: true, rerankModelId: 'saved-id' })
      )
    );
  });

  it('delegates scrolling to the tab content container and enables portal popovers in limit tab tag filter', () => {
    mocks.tab = 'limit';
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        datasetIds: ['ds-1'],
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          conditions: [],
          open: true
        },
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    expect(mocks.modalProps).toEqual(
      expect.objectContaining({
        bodyStyles: {
          overflow: 'hidden',
          px: 0
        }
      })
    );
    expect(mocks.tagFilterRowsProps).toEqual(
      expect.objectContaining({
        usePortal: true,
        datasetIds: ['ds-1']
      })
    );
  });

  it('writes the automatic filter marker when switching the tag filter mode', async () => {
    mocks.tab = 'limit';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          conditions: [],
          open: true
        },
        onClose: vi.fn(),
        onSuccess
      })
    );

    expect(mocks.nodeInputSelectProps?.selectedType).toBe(FlowNodeInputTypeEnum.datasetTagFilter);
    mocks.nodeInputSelectProps?.onChange?.(FlowNodeInputTypeEnum.datasetTagFilterAuto);
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          collectionFilterMatch: {
            logic: DatasetTagFilterLogicEnum.AND,
            mode: 'auto',
            conditions: []
          }
        })
      )
    );
  });

  it('renders a closed automatic filter as off and hides the automatic tip', () => {
    mocks.tab = 'limit';
    const html = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        autoTagFilterTip: '按用户问题自动生成条件',
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          mode: 'auto',
          conditions: [],
          open: false
        },
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    // 关闭态（open:false）按关闭展示：不选中自动过滤，也不显示自动提示。
    expect(mocks.nodeInputSelectProps?.selectedType).toBe(FlowNodeInputTypeEnum.off);
    expect(html).not.toContain('按用户问题自动生成条件');
  });

  it('re-enables the automatic filter after it was closed', async () => {
    mocks.tab = 'limit';
    const onSuccess = vi.fn();
    renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        autoTagFilterTip: '按用户问题自动生成条件',
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          mode: 'auto',
          conditions: [],
          open: false
        },
        onClose: vi.fn(),
        onSuccess
      })
    );

    expect(mocks.nodeInputSelectProps?.selectedType).toBe(FlowNodeInputTypeEnum.off);
    mocks.nodeInputSelectProps?.onChange?.(FlowNodeInputTypeEnum.datasetTagFilterAuto);
    mocks.complete?.();
    await vi.waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(
        expect.objectContaining({
          collectionFilterMatch: {
            logic: DatasetTagFilterLogicEnum.AND,
            mode: 'auto',
            conditions: []
          }
        })
      )
    );
  });

  it('does not expose the tag filter modes for a legacy node', async () => {
    mocks.tab = 'limit';
    const onSuccess = vi.fn();
    const html = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        isLegacyTagFilter: true,
        collectionFilterMatch: '{"tags":{"$and":["legacy"]}}',
        onClose: vi.fn(),
        onSuccess
      })
    );

    // 旧版节点未升级：弹窗不开放新模式入口，也不回写旧版过滤值。
    expect(mocks.nodeInputSelectProps).toBeUndefined();
    expect(html).not.toContain('workflow:tag_filter');
    mocks.complete?.();
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(onSuccess.mock.calls[0][0]).not.toHaveProperty('collectionFilterMatch');
  });

  it('renders the automatic filter tip instead of manual condition rows', () => {
    mocks.tab = 'limit';
    const html = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        showTagFilter: true,
        autoTagFilterTip: '按用户问题自动生成条件',
        collectionFilterMatch: {
          logic: DatasetTagFilterLogicEnum.AND,
          mode: 'auto',
          conditions: []
        },
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );

    expect(html).toContain('按用户问题自动生成条件');
    expect(mocks.tagFilterRowsProps).toBeUndefined();
  });

  it('normalizes a cleared rerank candidate num on submit', () => {
    const clearedForm: Record<string, unknown> = {
      searchMode: DatasetSearchModeEnum.embedding,
      rerankCandidateNum: ''
    };
    expect(Reflect.apply(formatDatasetParamsForSubmit, undefined, [clearedForm])).toMatchObject({
      rerankCandidateNum: 100
    });

    expect(
      formatDatasetParamsForSubmit({
        searchMode: DatasetSearchModeEnum.embedding,
        rerankCandidateNum: 20
      } as DatasetParamsModalFormType)
    ).toMatchObject({ rerankCandidateNum: 20 });
  });

  it('shows auto rerank badge without switch and hides similarity for multi-embedding non-fullText mode', async () => {
    const onSuccess = vi.fn();
    const autoHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        similarity: 0.6,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess
      })
    );
    expect(autoHtml).toContain('common:core.dataset.search.auto_rerank_label');
    expect(autoHtml).toContain('common:core.dataset.search.multi_embedding_auto_rerank_desc');
    expect(mocks.rerankToggle).toBeUndefined();
    await mocks.complete?.();
    expect(onSuccess).toHaveBeenCalledOnce();

    // 纯原生 fullTextRecall 不进入自动重排态（仍保留手动开关）
    mocks.rerankToggle = undefined;
    const fullTextHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false,
        hasMultiEmbeddingModels: true,
        hasExternalDataset: false,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(fullTextHtml).not.toContain('common:core.dataset.search.auto_rerank_label');
    expect(fullTextHtml).not.toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_desc'
    );
    expect(mocks.rerankToggle).toBeTypeOf('function');

    // 原生 + 外部知识库混选时，即使使用 fullTextRecall 也会触发自动重排（与 SearchParamsTip、后端执行器保持一致）
    mocks.rerankToggle = undefined;
    const mixedExternalFullTextHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        usingReRank: false,
        hasMultiEmbeddingModels: true,
        hasExternalDataset: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(mixedExternalFullTextHtml).toContain('common:core.dataset.search.auto_rerank_label');
    expect(mixedExternalFullTextHtml).toContain(
      'common:core.dataset.search.multi_embedding_auto_rerank_desc'
    );
    expect(mocks.rerankToggle).toBeUndefined();

    const noRerankDeployedHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: undefined,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(noRerankDeployedHtml).toContain('common:core.ai.Not deploy rerank model');
    expect(noRerankDeployedHtml).not.toContain('common:core.dataset.search.auto_rerank_label');

    mocks.tab = 'limit';
    const limitTabHtml = renderToStaticMarkup(
      React.createElement(DatasetParamsModal, {
        searchMode: DatasetSearchModeEnum.embedding,
        usingReRank: false,
        similarity: 0.6,
        hasMultiEmbeddingModels: true,
        onClose: vi.fn(),
        onSuccess: vi.fn()
      })
    );
    expect(limitTabHtml).toContain('common:core.dataset.search.No support similarity');
  });
});
