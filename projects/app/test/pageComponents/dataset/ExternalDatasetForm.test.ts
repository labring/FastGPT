// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import type {
  ExternalDatasetPluginReadType,
  ExternalDatasetRemoteItemType
} from '@fastgpt/global/openapi/core/dataset/external/api';

type SelectOption = { label: string; value: string };

const mocks = vi.hoisted(() => ({
  getExternalDatasetPlugins: vi.fn(),
  postValidateExternalDataset: vi.fn(),
  postListRemoteExternalDatasets: vi.fn(),
  toast: vi.fn()
}));

vi.mock('@chakra-ui/react', () => {
  const div = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  return {
    Box: div,
    Flex: div,
    VStack: div,
    Text: div,
    Spinner: () => null,
    Switch: () => null,
    Button: ({
      children,
      onClick,
      isDisabled,
      isLoading
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      isDisabled?: boolean;
      isLoading?: boolean;
    }) =>
      React.createElement(
        'button',
        { type: 'button', onClick, disabled: Boolean(isDisabled || isLoading) },
        children
      ),
    IconButton: ({
      onClick,
      isDisabled,
      'aria-label': ariaLabel
    }: {
      onClick?: () => void;
      isDisabled?: boolean;
      'aria-label'?: string;
    }) =>
      React.createElement('button', {
        type: 'button',
        onClick,
        disabled: Boolean(isDisabled),
        'aria-label': ariaLabel
      }),
    Input: ({
      placeholder,
      value,
      onChange
    }: {
      placeholder?: string;
      value?: string;
      onChange?: React.ChangeEventHandler<HTMLInputElement>;
    }) => React.createElement('input', { placeholder, value: value ?? '', onChange })
  };
});

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));

vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({
    data: [],
    loading: false,
    runAsync: vi.fn()
  })
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('label', null, children)
}));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({
    list,
    value,
    isDisabled,
    placeholder,
    onChange
  }: {
    list: SelectOption[];
    value?: string;
    isDisabled?: boolean;
    placeholder?: string;
    onChange?: (next: string) => void;
  }) =>
    React.createElement(
      'select',
      {
        value: value ?? '',
        disabled: Boolean(isDisabled),
        'data-placeholder': placeholder ?? '',
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onChange?.(e.target.value)
      },
      list.map((opt) =>
        React.createElement('option', { key: opt.value, value: opt.value }, opt.label)
      )
    )
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' }
  })
}));
vi.mock('@/web/core/dataset/api', () => ({
  getExternalDatasetPlugins: mocks.getExternalDatasetPlugins,
  postValidateExternalDataset: mocks.postValidateExternalDataset,
  postListRemoteExternalDatasets: mocks.postListRemoteExternalDatasets
}));

import ExternalDatasetForm, {
  getExternalDatasetIncompleteReason
} from '@/pageComponents/dataset/ExternalDatasetForm';
import { ExternalDatasetSecretMaskedValue } from '@fastgpt/global/core/dataset/constants';
import { getExternalDatasetCourseUrl } from '@/web/core/dataset/constants';

const pluginDetailOverride: Partial<ExternalDatasetPluginReadType> = {
  pluginId: 'dify-dataset',
  name: { en: 'Dify', 'zh-CN': 'Dify' },
  supportedEvents: ['validate', 'listDatasets', 'search'],
  secretSchema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string', title: 'Base URL', description: 'Endpoint URL' },
      apiKey: { type: 'string', title: 'API Key', description: 'API Key', isSecret: true }
    },
    required: ['baseUrl', 'apiKey']
  }
};

const createDeferred = <T>() => {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('ExternalDatasetForm real React lifecycle: connection switch race, >100 pagination, and concurrent loading recovery', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  const findButton = (textPart: string): HTMLButtonElement => {
    const button = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes(textPart)
    );
    if (!button) throw new Error(`Button containing "${textPart}" not found`);
    return button;
  };

  const setInputValue = async (input: HTMLInputElement, nextValue: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, nextValue);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('discards stale connection A preload after switching to connection B and never re-injects old remoteDatasetId', async () => {
    const reqA = createDeferred<{ datasets: ExternalDatasetRemoteItemType[]; hasMore: boolean }>();
    const reqB = createDeferred<{ datasets: ExternalDatasetRemoteItemType[]; hasMore: boolean }>();

    mocks.postValidateExternalDataset.mockResolvedValue({ ok: true });
    mocks.postListRemoteExternalDatasets
      .mockReturnValueOnce(reqA.promise)
      .mockReturnValueOnce(reqB.promise);

    let latestConfig: ExternalDatasetConfigType = {
      pluginId: 'dify-dataset',
      source: 'system',
      remoteDatasetId: 'remote-a-1',
      remoteDatasetName: 'Conn A KB',
      secrets: { baseUrl: 'https://a.example.com', apiKey: 'key-a' }
    };

    function Holder() {
      const [config, setConfig] = useState<ExternalDatasetConfigType>(latestConfig);
      latestConfig = config;
      return React.createElement(ExternalDatasetForm, {
        value: config,
        onChange: setConfig,
        datasetId: '507f1f77bcf86cd799439011',
        lockedPluginId: 'dify-dataset',
        pluginDetailOverride
      });
    }

    await act(async () => {
      root.render(React.createElement(Holder));
    });
    expect(mocks.postListRemoteExternalDatasets).toHaveBeenCalledTimes(1);

    // 切换连接到 B：立即清空旧 remoteDatasetId / remoteDatasetName 并废弃 A 的在途请求
    const baseUrlInput = container.querySelector<HTMLInputElement>('input[placeholder="Base URL"]');
    if (!baseUrlInput) throw new Error('Base URL input not found');
    await setInputValue(baseUrlInput, 'https://b.example.com');

    expect(latestConfig.remoteDatasetId).toBeUndefined();
    expect(latestConfig.remoteDatasetName).toBeUndefined();

    // 触发连接 B 测试连接，B 先返回空列表，A 晚到返回旧选项 -> 必须丢弃 A 且绝不把 remote-a-1 塞回下拉
    await act(async () => {
      findButton('dataset:external_dataset_connection_test').click();
    });
    await act(async () => {
      reqB.resolve({ datasets: [], hasMore: false });
    });
    await act(async () => {
      reqA.resolve({ datasets: [{ id: 'remote-a-1', name: 'Conn A KB' }], hasMore: false });
    });

    const remoteSelect = container.querySelector<HTMLSelectElement>('select');
    expect(remoteSelect).not.toBeNull();
    expect(remoteSelect?.disabled).toBe(true);
    expect(remoteSelect?.getAttribute('data-placeholder')).toBe(
      'dataset:external_dataset_remote_test_first_placeholder'
    );
    expect(container.querySelectorAll('select option')).toHaveLength(0);
    // 不再降级成允许手输的文本输入框
    expect(
      container.querySelector('input[placeholder="dataset:external_dataset_remote_id_placeholder"]')
    ).toBeNull();
  });

  it('recovers connection test button cleanly when test connection and load-more interleave on the same connection, and supports >100 pagination without manual ID toggle', async () => {
    const page1Items = Array.from({ length: 100 }, (_, i) => ({
      id: `remote-${i + 1}`,
      name: `Remote KB ${i + 1}`
    }));
    const reqTest1 = createDeferred<{
      datasets: ExternalDatasetRemoteItemType[];
      hasMore: boolean;
    }>();
    const reqTest2 = createDeferred<{
      datasets: ExternalDatasetRemoteItemType[];
      hasMore: boolean;
    }>();
    const reqLoadMore = createDeferred<{
      datasets: ExternalDatasetRemoteItemType[];
      hasMore: boolean;
    }>();

    mocks.postValidateExternalDataset.mockResolvedValue({ ok: true });
    mocks.postListRemoteExternalDatasets
      .mockReturnValueOnce(reqTest1.promise)
      .mockReturnValueOnce(reqTest2.promise)
      .mockReturnValueOnce(reqLoadMore.promise);

    const parentId = '507f1f77bcf86cd799439012';
    let latestConfig: ExternalDatasetConfigType = {
      pluginId: 'dify-dataset',
      source: 'system',
      secrets: { baseUrl: 'https://b.example.com', apiKey: 'key-b' }
    };

    function Holder() {
      const [config, setConfig] = useState<ExternalDatasetConfigType>(latestConfig);
      latestConfig = config;
      return React.createElement(ExternalDatasetForm, {
        parentId,
        value: config,
        onChange: setConfig,
        lockedPluginId: 'dify-dataset',
        pluginDetailOverride
      });
    }

    await act(async () => {
      root.render(React.createElement(Holder));
    });

    // 0. 测试连接前，目标远端知识库为禁用下拉态，不允许手动输入
    const initialSelect = container.querySelector<HTMLSelectElement>('select');
    expect(initialSelect?.disabled).toBe(true);
    expect(initialSelect?.getAttribute('data-placeholder')).toBe(
      'dataset:external_dataset_remote_test_first_placeholder'
    );

    // 1. 先成功加载第 1 页（100 条 + hasMore=true）
    await act(async () => {
      findButton('dataset:external_dataset_connection_test').click();
    });
    await act(async () => {
      reqTest1.resolve({ datasets: page1Items, hasMore: true });
    });
    expect(container.querySelectorAll('select option')).toHaveLength(100);
    expect(container.querySelector<HTMLSelectElement>('select')?.disabled).toBe(false);
    expect(findButton('dataset:external_dataset_connection_test').disabled).toBe(false);

    // 2. 同连接并发交错：先点测试连接（seq=N），回包前再点加载更多（seq=N+1）
    await act(async () => {
      findButton('dataset:external_dataset_connection_test').click();
    });
    expect(findButton('dataset:external_dataset_connection_test').disabled).toBe(true);

    await act(async () => {
      findButton('common:request_more').click();
    });
    expect(findButton('common:request_more').disabled).toBe(true);
    // 统一请求状态机切换至 loadMore，测试连接按钮不再遗留忙碌态
    expect(findButton('dataset:external_dataset_connection_test').disabled).toBe(false);

    // 3. loadMore 先完成，过期 test2 晚到 -> 列表保留第 101 项且测试按钮保持可点（永不卡死）
    await act(async () => {
      reqLoadMore.resolve({
        datasets: [{ id: 'remote-101', name: 'Remote KB 101' }],
        hasMore: false
      });
    });
    await act(async () => {
      reqTest2.resolve({ datasets: page1Items, hasMore: true });
    });

    expect(mocks.postValidateExternalDataset).toHaveBeenCalledWith(
      expect.objectContaining({ parentId })
    );
    expect(
      mocks.postListRemoteExternalDatasets.mock.calls.map(([body]) => [
        body.parentId,
        body.datasetId,
        body.input.page
      ])
    ).toEqual([
      [parentId, undefined, 1],
      [parentId, undefined, 1],
      [parentId, undefined, 2]
    ]);

    const options = Array.from(container.querySelectorAll<HTMLOptionElement>('select option'));
    expect(options).toHaveLength(101);
    expect(options.at(-1)?.value).toBe('remote-101');
    expect(findButton('dataset:external_dataset_connection_test').disabled).toBe(false);

    // 4. 拉取到远端列表时统一使用下拉框，不再展示手动输入 ID 切换按钮
    const toggleButtons = Array.from(container.querySelectorAll('button')).filter((el) =>
      el.textContent?.includes('dataset:external_dataset_remote_id_placeholder')
    );
    expect(toggleButtons).toHaveLength(0);
  });

  it('reuses SecretValueInput for isSecret fields in edit mode (shows configured badge, keeps remoteDatasetId on cancel, updates on confirm)', async () => {
    mocks.postListRemoteExternalDatasets.mockResolvedValue({
      datasets: [{ id: 'remote-a-1', name: 'Conn A KB' }],
      hasMore: false
    });

    let latestConfig: ExternalDatasetConfigType = {
      pluginId: 'dify-dataset',
      source: 'system',
      remoteDatasetId: 'remote-a-1',
      remoteDatasetName: 'Conn A KB',
      secrets: { baseUrl: 'https://a.example.com', apiKey: ExternalDatasetSecretMaskedValue }
    };

    function Holder() {
      const [config, setConfig] = useState<ExternalDatasetConfigType>(latestConfig);
      latestConfig = config;
      return React.createElement(ExternalDatasetForm, {
        value: config,
        onChange: setConfig,
        datasetId: '507f1f77bcf86cd799439011',
        lockedPluginId: 'dify-dataset',
        pluginDetailOverride
      });
    }

    await act(async () => {
      root.render(React.createElement(Holder));
    });

    // 编辑态脱敏密文复用 SecretValueInput，展示“已配置”徽标与编辑按钮，而非明文或 ****** 密码框
    expect(container.textContent).toContain('common:had_auth_value');
    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="common:Edit"]');
    expect(editBtn).not.toBeNull();

    // 点击编辑后点击取消：不清除已有 remoteDatasetId 与掩码值
    await act(async () => {
      editBtn?.click();
    });
    const secretDraftInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="API Key"]'
    );
    expect(secretDraftInput).not.toBeNull();
    expect(secretDraftInput?.value).toBe('');
    await setInputValue(secretDraftInput!, 'sk-temp-unsaved');
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="common:Close"]'
    );
    await act(async () => {
      cancelBtn?.click();
    });
    expect(latestConfig.secrets?.apiKey).toBe(ExternalDatasetSecretMaskedValue);
    expect(latestConfig.remoteDatasetId).toBe('remote-a-1');

    // 重新点击编辑并确认提交新密钥：写入新密钥并清空旧 remoteDatasetId 强制重选
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="common:Edit"]')?.click();
    });
    const nextDraftInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="API Key"]'
    );
    await setInputValue(nextDraftInput!, 'sk-new-live');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="common:Save"]')?.click();
    });
    expect(latestConfig.secrets?.apiKey).toBe('sk-new-live');
    expect(latestConfig.remoteDatasetId).toBeUndefined();
    expect(container.textContent).toContain('common:had_auth_value');
  });

  it('evaluates getExternalDatasetIncompleteReason accurately for create and edit flows', () => {
    // 1. 建库缺少名称 -> required_fields
    expect(
      getExternalDatasetIncompleteReason({
        config: {
          pluginId: 'dify-dataset',
          remoteDatasetId: 'kb-1',
          secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: 'dataset-123' }
        },
        secretSchema: pluginDetailOverride.secretSchema,
        supportedEvents: pluginDetailOverride.supportedEvents,
        requireName: true,
        name: '   '
      })
    ).toBe('required_fields');

    // 2. 缺少必填 API Key -> required_fields
    expect(
      getExternalDatasetIncompleteReason({
        config: {
          pluginId: 'dify-dataset',
          secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: '' }
        },
        secretSchema: pluginDetailOverride.secretSchema,
        supportedEvents: pluginDetailOverride.supportedEvents,
        requireName: true,
        name: 'My KB'
      })
    ).toBe('required_fields');

    // 3. 凭据已填但未选远端知识库（支持 listDatasets）-> remote_dataset
    expect(
      getExternalDatasetIncompleteReason({
        config: {
          pluginId: 'dify-dataset',
          secrets: { baseUrl: 'https://api.dify.ai/v1', apiKey: 'dataset-123' }
        },
        secretSchema: pluginDetailOverride.secretSchema,
        supportedEvents: pluginDetailOverride.supportedEvents,
        requireName: true,
        name: 'My KB'
      })
    ).toBe('remote_dataset');

    // 4. 全部就绪（含编辑态掩码占位符）-> null
    expect(
      getExternalDatasetIncompleteReason({
        config: {
          pluginId: 'dify-dataset',
          remoteDatasetId: 'kb-1',
          secrets: {
            baseUrl: 'https://api.dify.ai/v1',
            apiKey: ExternalDatasetSecretMaskedValue
          }
        },
        secretSchema: pluginDetailOverride.secretSchema,
        supportedEvents: pluginDetailOverride.supportedEvents,
        requireName: false
      })
    ).toBeNull();

    // 5. 带 default 的必填数字字段被用户显式清空（undefined）-> required_fields（不回弹到默认值）
    expect(
      getExternalDatasetIncompleteReason({
        config: {
          pluginId: 'custom-num',
          secrets: { port: undefined }
        },
        secretSchema: {
          type: 'object',
          properties: {
            port: { type: 'integer', default: 8080 }
          },
          required: ['port']
        },
        supportedEvents: ['search'],
        requireName: false
      })
    ).toBe('required_fields');
  });

  it('uses explicit placeholder or field title instead of repeating long description in inputs', async () => {
    await act(async () => {
      root.render(
        React.createElement(ExternalDatasetForm, {
          lockedPluginId: 'custom-http-dataset',
          pluginDetailOverride: {
            pluginId: 'custom-http-dataset',
            secretSchema: {
              type: 'object',
              properties: {
                baseUrl: {
                  type: 'string',
                  title: 'API 地址',
                  description: '遵循 FastGPT 标准外部知识库 REST 契约的服务基础地址'
                },
                authHeaderValue: {
                  type: 'string',
                  title: '认证请求头值',
                  description: '鉴权请求头值（加密保存）',
                  placeholder: 'Bearer your-token',
                  isSecret: true
                }
              },
              required: ['baseUrl']
            },
            supportedEvents: ['search', 'validate', 'listDatasets']
          },
          value: { pluginId: 'custom-http-dataset', secrets: {} },
          onChange: vi.fn()
        })
      );
    });

    const inputs = Array.from(container.querySelectorAll('input'));
    expect(inputs.map((el) => el.getAttribute('placeholder'))).toEqual([
      'API 地址',
      'Bearer your-token'
    ]);
  });

  it('resolves per-provider documentation paths with overview fallback for custom plugins', () => {
    expect(getExternalDatasetCourseUrl('dify-dataset')).toBe(
      '/guide/dataset/external-dataset/dify'
    );
    expect(getExternalDatasetCourseUrl('ragflow-dataset')).toBe(
      '/guide/dataset/external-dataset/ragflow'
    );
    expect(getExternalDatasetCourseUrl('maxkb-dataset')).toBe(
      '/guide/dataset/external-dataset/maxkb'
    );
    expect(getExternalDatasetCourseUrl('custom-http-dataset')).toBe(
      '/guide/dataset/external-dataset/custom-http'
    );
    expect(getExternalDatasetCourseUrl('acme-custom-plugin')).toBe(
      '/guide/dataset/external-dataset/overview'
    );
    expect(getExternalDatasetCourseUrl(undefined)).toBe('/guide/dataset/external-dataset/overview');
  });
});
