import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { ExternalDatasetDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';

const mocks = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  defaults: vi.fn(),
  values: undefined as Record<string, unknown> | undefined,
  dirty: new Set<string>(),
  select: vi.fn(),
  defaultVlmId: undefined as string | undefined
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (fn: () => void | (() => void)) => {
    mocks.effects.push(fn);
  }
}));
vi.mock('@/web/core/ai/model/modelData', () => ({ getModelDefault: mocks.defaults }));
vi.mock('react-hook-form', () => ({
  useForm: ({ defaultValues }: { defaultValues?: Record<string, unknown> }) => {
    mocks.values ??= { ...defaultValues };
    return {
      register: () => ({}),
      watch: (key: string) => mocks.values?.[key],
      getValues: (key: string) => mocks.values?.[key],
      getFieldState: (key: string) => ({ isDirty: mocks.dirty.has(key) }),
      setValue: (key: string, value: unknown, options?: { shouldDirty?: boolean }) => {
        mocks.values![key] = value;
        if (options?.shouldDirty) mocks.dirty.add(key);
      },
      handleSubmit: (fn: (value: unknown) => unknown) => () => fn(mocks.values)
    };
  }
}));
vi.mock('next/router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ runAsync: vi.fn(), loading: false })
}));
vi.mock('@fastgpt/web/common/file/hooks/useUploadAvatar', () => ({
  useUploadAvatar: () => ({ Component: () => null, handleFileSelectorOpen: vi.fn() })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) =>
    React.createElement('div', null, children, footer)
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children, required }: { children: React.ReactNode; required?: boolean }) =>
    React.createElement('label', { 'data-required': required }, children)
}));
vi.mock('@/components/Select/AIModelSelector', () => ({
  default: (props: unknown) => {
    mocks.select(props);
    return null;
  }
}));
vi.mock('@/pageComponents/dataset/ApiDatasetForm', () => ({ default: () => null }));
vi.mock('@/components/common/ComplianceTip/index', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({
    children,
    label,
    isDisabled
  }: {
    children: React.ReactNode;
    label?: string;
    isDisabled?: boolean;
  }) => React.createElement('span', { 'data-tooltip': isDisabled ? '' : (label ?? '') }, children)
}));
vi.mock('@/pageComponents/dataset/ExternalDatasetForm', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/pageComponents/dataset/ExternalDatasetForm')>();
  return {
    ...actual,
    default: ({ parentId }: { parentId?: string }) =>
      React.createElement('span', { 'data-parent': parentId })
  };
});
import CreateModal from '@/pageComponents/dataset/list/CreateModal';

describe('dataset CreateModal model settings', () => {
  beforeEach(() => {
    mocks.select.mockClear();
    mocks.effects = [];
    mocks.values = undefined;
    mocks.dirty.clear();
    mocks.defaults.mockReset().mockImplementation(async ({ modelType, defaultKey }) => ({
      modelId: defaultKey === 'datasetImageLLM' ? mocks.defaultVlmId : modelType + '-default'
    }));
    mocks.defaultVlmId = undefined;
  });
  it('marks the two required models and offers an explicit unset VLM selection', () => {
    const html = renderToStaticMarkup(
      React.createElement(CreateModal, { type: DatasetTypeEnum.dataset, onClose: vi.fn() })
    );
    expect(html).toContain('data-required="true">common:core.ai.model.Vector Model');
    expect(html).toContain('data-required="true">common:core.ai.model.Dataset Agent Model');
    const selectors = mocks.select.mock.calls.map(([props]) => props);
    expect(selectors[0].canBeUnset).toBeUndefined();
    expect(selectors[1].canBeUnset).toBeUndefined();
    expect(selectors[2]).toMatchObject({
      canBeUnset: true,
      unsetLabel: 'common:not_set',
      value: ''
    });
  });
  it('loads the default VLM asynchronously without a parent catalog', async () => {
    mocks.defaultVlmId = 'default-vision';
    renderToStaticMarkup(
      React.createElement(CreateModal, { type: DatasetTypeEnum.dataset, onClose: vi.fn() })
    );
    mocks.effects.forEach((effect) => effect());
    await vi.waitFor(() => expect(mocks.values?.vlmModelId).toBe('default-vision'));
    mocks.select.mockClear();
    renderToStaticMarkup(
      React.createElement(CreateModal, { type: DatasetTypeEnum.dataset, onClose: vi.fn() })
    );
    expect(mocks.select.mock.calls[2][0]).toMatchObject({
      value: 'default-vision',
      canBeUnset: true
    });
  });

  it('disables Create button with hover tooltip for external datasets until required fields and remote target are filled', () => {
    const difyPlugin: ExternalDatasetDetailType = {
      pluginId: 'dify-dataset',
      source: 'system',
      isLatestVersion: true,
      etag: 'etag-1',
      icon: '',
      description: { en: 'Dify', 'zh-CN': 'Dify' },
      type: 'externalDataset',
      name: { en: 'Dify', 'zh-CN': 'Dify' },
      version: '1.0.0',
      supportedEvents: ['search', 'validate', 'listDatasets'],
      secretSchema: {
        type: 'object',
        required: ['baseUrl', 'apiKey'],
        properties: {
          baseUrl: { type: 'string', default: 'https://api.dify.ai/v1' },
          apiKey: { type: 'string', isSecret: true }
        }
      },
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
    };

    // 1. 初始状态：名称和 apiKey 均未填 -> 创建按钮禁用 + 必填提示
    const htmlIncomplete = renderToStaticMarkup(
      React.createElement(CreateModal, {
        parentId: '507f1f77bcf86cd799439012',
        type: DatasetTypeEnum.externalDataset,
        externalPlugin: difyPlugin,
        onClose: vi.fn()
      })
    );
    expect(htmlIncomplete).toContain('data-parent="507f1f77bcf86cd799439012"');
    expect(htmlIncomplete).toContain(
      'data-tooltip="dataset:external_dataset_required_incomplete_tip"'
    );
    expect(htmlIncomplete).toMatch(/<button[^>]*disabled=""[^>]*>common:Create<\/button>/);

    // 2. 填好名称与密钥但未选远端知识库 -> 创建按钮仍禁用 + 提示先连接测试选库
    mocks.values = {
      ...mocks.values,
      name: 'My Dify KB',
      externalDatasetConfig: {
        pluginId: 'dify-dataset',
        source: 'system',
        secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: 'dataset-live' }
      }
    };
    const htmlMissingRemote = renderToStaticMarkup(
      React.createElement(CreateModal, {
        type: DatasetTypeEnum.externalDataset,
        externalPlugin: difyPlugin,
        onClose: vi.fn()
      })
    );
    // 连接测试与提交始终取同一份表单的目标目录。
    expect(htmlMissingRemote).toContain('data-parent="507f1f77bcf86cd799439012"');
    expect(htmlMissingRemote).toContain(
      'data-tooltip="dataset:external_dataset_remote_select_required_tip"'
    );
    expect(htmlMissingRemote).toMatch(/<button[^>]*disabled=""[^>]*>common:Create<\/button>/);

    // 3. 选好远端知识库后 -> 创建按钮可点击且无禁用提示
    mocks.values = {
      ...mocks.values,
      externalDatasetConfig: {
        pluginId: 'dify-dataset',
        source: 'system',
        remoteDatasetId: 'remote-kb-1',
        secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: 'dataset-live' }
      }
    };
    const htmlReady = renderToStaticMarkup(
      React.createElement(CreateModal, {
        type: DatasetTypeEnum.externalDataset,
        externalPlugin: difyPlugin,
        onClose: vi.fn()
      })
    );
    expect(htmlReady).toContain('data-tooltip=""');
    expect(htmlReady).not.toMatch(/<button[^>]*disabled=""[^>]*>common:Create<\/button>/);
  });
});
