import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { JSDOM } from 'jsdom';
import { createInstance } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  filterReferenceListByInputType,
  normalizeInputValue,
  parseToolParamsFormValue,
  SecretInputForm,
  type SecretReferenceList,
  type ToolParamsFormType
} from '@/pageComponents/app/tool/SecretInputModal';
import { getBoundTeamSecretId } from '@/pageComponents/app/tool/ToolSecret/useInvalidTeamSecretsMap';
import { sanitizeImportedWorkflowSecrets } from '@/pageComponents/app/tool/ToolSecret/sanitizeImportedSecrets';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  getNodeInputValueSchema,
  valueMatchesSchema
} from '@fastgpt/workflow-core/template/valueSchema';
import { createWorkflowDocument } from '@fastgpt/workflow-core/domain/document';
import { validateWorkflow } from '@fastgpt/workflow-core/validation';
import commonZh from '@fastgpt/web/i18n/zh-CN/common.json';
import appZh from '@fastgpt/web/i18n/zh-CN/app.json';
import workflowZh from '@fastgpt/web/i18n/zh-CN/workflow.json';

const translation = createInstance();
await translation.init({
  lng: 'zh-CN',
  fallbackLng: false,
  defaultNS: 'common',
  keySeparator: false,
  resources: { 'zh-CN': { common: commonZh, app: appZh, workflow: workflowZh } }
});

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: translation.t, i18n: translation })
}));
vi.mock('@chakra-ui/react', async () => {
  const { createElement, forwardRef } = await import('react');
  const box = ({
    as = 'div',
    children,
    id,
    onSubmit,
    onClick,
    'data-mode': dataMode,
    'aria-disabled': ariaDisabled,
    'aria-pressed': ariaPressed
  }: any) =>
    createElement(
      as,
      {
        id,
        onSubmit,
        onClick,
        'data-mode': dataMode,
        'aria-disabled': ariaDisabled,
        'aria-pressed': ariaPressed
      },
      children
    );
  return {
    Box: box,
    Flex: box,
    HStack: box,
    VStack: box,
    Tag: box,
    Skeleton: () => null,
    IconButton: ({ onClick, 'aria-label': label }: any) =>
      createElement('button', { type: 'button', onClick, 'aria-label': label }),
    Button: ({ children, onClick }: any) =>
      createElement('button', { type: 'button', onClick }, children),
    Input: forwardRef<HTMLInputElement, any>(
      ({ name, onChange, onBlur, value, placeholder }, ref) =>
        createElement('input', { name, onChange, onBlur, value, placeholder, ref })
    ),
    useDisclosure: () => ({ isOpen: false, onToggle: vi.fn() })
  };
});
vi.mock('@fastgpt/web/components/common/Radio/LeftRadio', () => ({
  default: ({ list, onChange }: any) =>
    React.createElement(
      React.Fragment,
      null,
      ...list.map((item: any) =>
        React.createElement(
          'div',
          { key: item.value },
          React.createElement(
            'button',
            { type: 'button', 'data-mode': item.value, onClick: () => onChange(item.value) },
            item.title
          ),
          item.children
        )
      )
    )
}));
vi.mock('@fastgpt/web/components/core/workflow/NodeInputSelect', async () => {
  const React = await import('react');
  const { FlowNodeInputTypeEnum } = await import('@fastgpt/global/core/workflow/node/constant');
  return {
    default: ({ onChange, selectedType }: any) =>
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'switch-mode',
          onClick: () =>
            onChange(
              selectedType === FlowNodeInputTypeEnum.reference
                ? FlowNodeInputTypeEnum.password
                : FlowNodeInputTypeEnum.reference
            )
        },
        'Reference'
      )
  };
});

const requestMocks = vi.hoisted(() => ({
  getPluginToolSecretList: vi.fn(),
  deletePluginToolSecret: vi.fn(),
  isPlus: true,
  secretListResult: undefined as
    | {
        mySecrets: Array<{
          id: string;
          name: string;
          isShared: boolean;
          isOwner: boolean;
          available: boolean;
          missingRequiredKeys: string[];
          owner: { tmbId: string; name: string; avatar: string };
          createTime: string;
          updateTime: string;
        }>;
        teamSecrets: Array<{
          id: string;
          name: string;
          isShared: boolean;
          isOwner: boolean;
          available: boolean;
          missingRequiredKeys: string[];
          owner: { tmbId: string; name: string; avatar: string };
          createTime: string;
          updateTime: string;
        }>;
        selectedSecretStatus?: {
          id: string;
          exists: boolean;
          available: boolean;
          missingRequiredKeys: string[];
          name?: string;
          isShared?: boolean;
          isOwner?: boolean;
          owner?: { tmbId: string; name: string; avatar: string };
        };
      }
    | undefined
}));

vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const React = await import('react');
  return {
    useRequest: (
      fn: () => Promise<unknown>,
      opts?: { onSuccess?: (data: any) => void; refreshDeps?: unknown[] }
    ) => {
      const [data, setData] = React.useState<unknown>(undefined);
      const ranRef = React.useRef(false);
      React.useEffect(() => {
        if (ranRef.current || requestMocks.secretListResult === undefined) return;
        ranRef.current = true;
        void Promise.resolve(fn()).then((res) => {
          setData(res);
          opts?.onSuccess?.(res);
        });
      });
      return { data, loading: false, run: vi.fn(), runAsync: vi.fn() };
    }
  };
});
vi.mock('@/web/core/app/api/tool', () => ({ getAppToolTemplates: vi.fn() }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: requestMocks.isPlus } })
}));
vi.mock('@/web/core/plugin/team/api', () => ({
  getPluginToolSecretList: requestMocks.getPluginToolSecretList,
  deletePluginToolSecret: requestMocks.deletePluginToolSecret
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    ConfirmModal: () => null,
    openConfirm:
      ({ onConfirm }: { onConfirm?: () => void }) =>
      () =>
        onConfirm?.()
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: translation.t, i18n: translation })
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: any) => children
}));
vi.mock('@/pageComponents/app/tool/ToolSecret/InlineSecretForm', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({
  default: ({ children }: any) => children
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: ({ label }: { label: string }) => React.createElement('span', null, label)
}));
vi.mock('@/pageComponents/account/team/OrgManage/IconButton', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({ default: () => null }));
vi.mock('@/components/core/app/formRender', () => ({ default: () => null }));
vi.mock('@/components/common/Modal/UseGuideModal', () => ({ default: () => null }));

const input: FlowNodeInputItemType = {
  key: NodeInputKeyEnum.systemInputConfig,
  label: 'Authorization',
  renderTypeList: [FlowNodeInputTypeEnum.hidden],
  inputList: [{ key: 'apiKey', label: 'API key', inputType: 'secret' }]
};

describe('SecretInputForm authorization output', () => {
  let dom: JSDOM;
  let root: ReturnType<typeof createRoot>;
  const onChange = vi.fn();
  const onSubmit = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    requestMocks.isPlus = true;
    requestMocks.secretListResult = undefined;
    requestMocks.getPluginToolSecretList.mockImplementation(
      async () => requestMocks.secretListResult
    );
    dom = new JSDOM('<div id="root"></div>');
    for (const name of ['window', 'document', 'HTMLElement', 'FileList', 'Blob'] as const)
      vi.stubGlobal(name, name === 'window' ? dom.window : dom.window[name]);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(dom.window.document.getElementById('root')!);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });
  const render = async ({
    value,
    hasSystemSecret = true,
    inputConfig = input
  }: {
    value?: FlowNodeInputItemType['value'];
    hasSystemSecret?: boolean;
    inputConfig?: typeof input;
  } = {}) => {
    await act(async () =>
      root.render(
        React.createElement(SecretInputForm, {
          inputConfig: { ...inputConfig, value },
          hasSystemSecret,
          onChange,
          onSubmit,
          formId: 'authorization'
        })
      )
    );
  };
  const submit = async () => {
    await act(async () =>
      dom.window.document
        .querySelector('form')!
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    );
    const value = onSubmit.mock.lastCall![0];
    expect(valueMatchesSchema(value, getNodeInputValueSchema({ input })!)).toBe(true);
    const node: StoreNodeItemType = {
      nodeId: 'authorized-tool',
      name: 'Tool',
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [{ ...input, value }],
      outputs: []
    };
    const document = createWorkflowDocument({ nodes: [node], executionEdges: [] });
    const diagnostics = validateWorkflow(document, {
      invalidReferencePolicy: 'error'
    }).filter(
      (diagnostic) =>
        diagnostic.nodeId === node.nodeId &&
        diagnostic.code !== WorkflowDiagnosticCodeEnum.nodeNotReachable
    );
    expect(diagnostics).toEqual([]);
    return value;
  };

  it.each([
    undefined,
    { type: SystemToolSecretInputTypeEnum.system, value: { apiKey: { secret: '', value: '' } } },
    {
      type: SystemToolSecretInputTypeEnum.system,
      value: { apiKey: { secret: 'stale-ciphertext', value: 'stale-text' } }
    }
  ])('emits only type for default or legacy platform authorization: %j', async (value) => {
    await render({ value });
    expect(onChange).toHaveBeenLastCalledWith({ type: 'system' });
    expect(await submit()).toEqual({ type: 'system' });
  });

  it('emits only type and secretId for team secret authorization', async () => {
    const value = {
      type: SystemToolSecretInputTypeEnum.team,
      secretId: '68ad85a7463006c963799a10',
      value: { apiKey: { value: 'stale-manual' } }
    };
    await render({ value });
    expect(onChange).toHaveBeenLastCalledWith({
      type: 'team',
      secretId: '68ad85a7463006c963799a10'
    });
    expect(await submit()).toEqual({
      type: 'team',
      secretId: '68ad85a7463006c963799a10'
    });
  });

  it('preserves explicit unconfigured state in inline mode without auto-emitting system or team secret until user selects', async () => {
    requestMocks.secretListResult = {
      mySecrets: [],
      teamSecrets: []
    };
    await act(async () =>
      root.render(
        React.createElement(SecretInputForm, {
          parentId: 'systemTool-dalle3',
          source: 'system',
          inputConfig: {
            ...input,
            value: {
              type: SystemToolSecretInputTypeEnum.manual,
              value: {}
            }
          },
          hasSystemSecret: true,
          onChange
        })
      )
    );
    await act(async () => {
      await Promise.resolve();
    });

    // 未操作密钥控件时绝不自动回写 { type: 'system' }，避免编辑普通参数保存时意外启用计费
    expect(onChange).not.toHaveBeenCalled();

    const systemButton = dom.window.document.querySelector(
      '[data-mode="system"]'
    ) as HTMLButtonElement | null;
    expect(systemButton).not.toBeNull();
    expect(systemButton?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      systemButton!.click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      type: SystemToolSecretInputTypeEnum.system
    });
  });

  it('normalizes legacy manual credentials and removes value when switching to platform authorization', async () => {
    const value: ToolParamsFormType = {
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { secret: 'existing-ciphertext', value: '' } }
    };
    await render({ value });
    const expected = { type: 'manual', value: { apiKey: { secret: 'existing-ciphertext' } } };
    expect(onChange).toHaveBeenLastCalledWith(expected);
    expect(await submit()).toEqual(expected);
    await act(async () =>
      (dom.window.document.querySelector('[data-mode="system"]') as HTMLButtonElement).click()
    );
    expect(onChange).toHaveBeenLastCalledWith({ type: 'system' });
    expect(await submit()).toEqual({ type: 'system' });
  });

  it('submits the original secret until the replacement is explicitly confirmed', async () => {
    const original = { type: 'manual', value: { apiKey: { secret: 'existing-ciphertext' } } };
    await render({ value: original as ToolParamsFormType, hasSystemSecret: false });
    const actionLabels = {
      Edit: translation.t('common:Edit'),
      Close: translation.t('common:Close'),
      Save: translation.t('common:Save')
    };
    const click = async (action: keyof typeof actionLabels) => {
      await act(async () =>
        dom.window.document
          .querySelector<HTMLButtonElement>(`[aria-label="${actionLabels[action]}"]`)!
          .click()
      );
    };
    await click('Edit');
    const input = dom.window.document.querySelector('input')!;
    expect(input.value).toBe('');
    await act(async () => Simulate.change(input, { target: { value: 'replacement' } } as any));
    await act(async () => Simulate.blur(input));
    expect(await submit()).toEqual(original);
    await click('Close');
    expect(await submit()).toEqual(original);

    await click('Edit');
    const replacement = dom.window.document.querySelector('input')!;
    expect(replacement.value).toBe('');
    await act(async () => Simulate.change(replacement, { target: { value: 'confirmed' } } as any));
    await click('Save');
    expect(await submit()).toEqual({ type: 'manual', value: { apiKey: { value: 'confirmed' } } });
    await click('Edit');
    expect(dom.window.document.querySelector('input')!.value).toBe('');
  });

  it('keeps default manual input wrappers when no platform credential exists', async () => {
    await render({ value: undefined, hasSystemSecret: false });
    const expected = { type: 'manual', value: { apiKey: { value: '' } } };
    expect(onChange).toHaveBeenLastCalledWith(expected);
    expect(await submit()).toEqual(expected);
  });

  it('preserves literal plugin labels, descriptions and URL placeholders', async () => {
    const placeholder = 'https://api.example.com/v1';
    const description = 'common:$t(common:Manual)';
    await render({
      hasSystemSecret: false,
      inputConfig: {
        ...input,
        inputList: [
          {
            key: 'apiKey',
            inputType: 'secret',
            label: 'common:System',
            description,
            placeholder
          }
        ]
      }
    });
    expect(dom.window.document.body.textContent).toContain('common:System');
    expect(dom.window.document.body.textContent).toContain(description);
    expect(dom.window.document.querySelector('input')?.placeholder).toBe(placeholder);
  });

  it.each([{ value: 'draft' }, { secret: 'existing-ciphertext' }])(
    'clears the old draft immediately when switching to reference mode: %j',
    async (apiKey) => {
      await act(async () =>
        root.render(
          React.createElement(SecretInputForm, {
            inputConfig: { ...input, value: { type: 'manual', value: { apiKey } } },
            renderReference: () => React.createElement('span', null, 'Select reference'),
            onChange,
            onSubmit,
            formId: 'authorization'
          })
        )
      );
      await act(async () =>
        (
          dom.window.document.querySelector('[data-testid="switch-mode"]') as HTMLButtonElement
        ).click()
      );
      expect(onChange.mock.lastCall?.[0].value?.apiKey).toBeUndefined();
      expect((await submit()).value?.apiKey).toBeUndefined();
    }
  );

  it('auto-selects mySecrets over teamSecrets on unconfigured mount even after inline parent echoes onChange, and forwards appId', async () => {
    const teamSecretId = '68ad85a7463006c963799a11';
    const mySecretId = '68ad85a7463006c963799a12';
    requestMocks.secretListResult = {
      mySecrets: [
        {
          id: mySecretId,
          name: 'My Key',
          isShared: false,
          isOwner: true,
          available: true,
          missingRequiredKeys: [],
          owner: { tmbId: 'tmb-1', name: 'Me', avatar: '' },
          createTime: '2026-12-01T00:00:00.000Z',
          updateTime: '2026-12-01T00:00:00.000Z'
        }
      ],
      teamSecrets: [
        {
          id: teamSecretId,
          name: 'Team Key',
          isShared: true,
          isOwner: false,
          available: true,
          missingRequiredKeys: [],
          owner: { tmbId: 'tmb-2', name: 'Alice', avatar: '' },
          createTime: '2026-12-01T00:00:00.000Z',
          updateTime: '2026-12-01T00:00:00.000Z'
        }
      ]
    };

    // 模拟 ConfigToolModal 内联受控父组件：挂载时首次 onChange 立刻把 inputConfig.value 写回为 { type: 'system' }，同时故意使用未 memo 的内联回调防止重渲染死循环回归
    const ControlledWrapper = () => {
      const [val, setVal] = React.useState<ToolParamsFormType | undefined>(undefined);
      return React.createElement(SecretInputForm, {
        appId: 'app-123',
        parentId: 'systemTool-dalle3',
        source: 'system',
        inputConfig: { ...input, value: val },
        hasSystemSecret: true,
        onChange: (next) => {
          setVal(next);
          onChange(next);
        },
        onSubmit,
        formId: 'authorization'
      });
    };

    await act(async () => {
      root.render(React.createElement(ControlledWrapper));
    });

    expect(requestMocks.getPluginToolSecretList).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'systemTool-dalle3',
        appId: 'app-123'
      })
    );
    expect(onChange).toHaveBeenLastCalledWith({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: mySecretId
    });
  });

  it('hides teamSecrets in OSS mode (isPlus=false) and hides system secret for team plugins', async () => {
    const teamSecretId = '68ad85a7463006c963799a13';
    requestMocks.isPlus = false;
    requestMocks.secretListResult = {
      mySecrets: [],
      teamSecrets: [
        {
          id: teamSecretId,
          name: 'Shared Key',
          isShared: true,
          isOwner: false,
          available: true,
          missingRequiredKeys: [],
          owner: { tmbId: 'tmb-2', name: 'Alice', avatar: '' },
          createTime: '2026-12-01T00:00:00.000Z',
          updateTime: '2026-12-01T00:00:00.000Z'
        }
      ]
    };

    await act(async () => {
      root.render(
        React.createElement(SecretInputForm, {
          parentId: 'systemTool-teamPlugin',
          source: 'teamId:team-1',
          inputConfig: { ...input, value: undefined },
          hasSystemSecret: true,
          onChange,
          onSubmit,
          formId: 'authorization'
        })
      );
    });

    // 开源版不展示也不自动选中 teamSecrets，团队插件不展示也不选中 system，直接落到 manual
    expect(dom.window.document.body.textContent).not.toContain('Shared Key');
    expect(dom.window.document.querySelector('[data-mode="system"]')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { value: '' } }
    });
  });

  it('renders unavailable team secrets as grayed-out and disabled instead of hiding them in Plus mode', async () => {
    const unavailableTeamSecretId = '68ad85a7463006c963799a14';
    requestMocks.isPlus = true;
    requestMocks.secretListResult = {
      mySecrets: [],
      teamSecrets: [
        {
          id: unavailableTeamSecretId,
          name: 'Incomplete Team Key',
          isShared: true,
          isOwner: false,
          available: false,
          missingRequiredKeys: ['apiKey'],
          owner: { tmbId: 'tmb-2', name: 'Alice', avatar: '' },
          createTime: '2026-12-01T00:00:00.000Z',
          updateTime: '2026-12-01T00:00:00.000Z'
        }
      ]
    };

    await act(async () => {
      root.render(
        React.createElement(SecretInputForm, {
          parentId: 'systemTool-dalle3',
          source: 'system',
          inputConfig: { ...input, value: undefined },
          hasSystemSecret: false,
          onChange,
          onSubmit,
          formId: 'authorization'
        })
      );
    });

    const disabledCard = Array.from(dom.window.document.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Incomplete Team Key')
    );
    expect(disabledCard).toBeDefined();
    expect(disabledCard?.getAttribute('aria-disabled')).toBe('true');

    // 不可用的团队密钥不应被自动选中，点击也不会触发切换
    expect(onChange).toHaveBeenLastCalledWith({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { value: '' } }
    });
    const callCountBeforeClick = onChange.mock.calls.length;
    await act(async () => {
      disabledCard?.click();
    });
    expect(onChange.mock.calls.length).toBe(callCountBeforeClick);
  });

  it('shows invalid banner and falls back when previously bound system secret was reset', async () => {
    await render({
      value: { type: SystemToolSecretInputTypeEnum.system },
      hasSystemSecret: false
    });

    expect(dom.window.document.querySelector('[data-mode="system"]')).toBeNull();
    expect(dom.window.document.body.textContent).toContain(
      translation.t('app:tool_secret_selected_invalid')
    );
    expect(onChange).toHaveBeenLastCalledWith({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { value: '' } }
    });
  });

  it('reports invalid team secret via onTeamSecretValidityChange when bound secret is deleted', async () => {
    const deletedSecretId = '68ad85a7463006c963799a99';
    const onTeamSecretValidityChange = vi.fn();
    requestMocks.secretListResult = {
      mySecrets: [],
      teamSecrets: [],
      selectedSecretStatus: {
        id: deletedSecretId,
        exists: false,
        available: false,
        missingRequiredKeys: []
      }
    };

    await act(async () => {
      root.render(
        React.createElement(SecretInputForm, {
          appId: 'app-123',
          parentId: 'systemTool-dalle3',
          source: 'system',
          inputConfig: {
            ...input,
            value: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: deletedSecretId
            }
          },
          hasSystemSecret: true,
          onChange,
          onTeamSecretValidityChange,
          onSubmit,
          formId: 'authorization'
        })
      );
    });

    expect(onTeamSecretValidityChange).toHaveBeenLastCalledWith(false);

    // 失效托管密钥状态下直接提交表单必须被拦截
    await act(async () =>
      dom.window.document
        .querySelector('form')!
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(onSubmit).not.toHaveBeenCalled();

    // 切换到 system 后恢复有效
    await act(async () =>
      (dom.window.document.querySelector('[data-mode="system"]') as HTMLButtonElement).click()
    );
    expect(onTeamSecretValidityChange).toHaveBeenLastCalledWith(true);
  });
});

const referenceList: SecretReferenceList = [
  {
    label: 'Node',
    value: 'node',
    children: [
      { label: 'Text', value: 'text', valueType: WorkflowIOValueTypeEnum.string },
      { label: 'Number', value: 'number', valueType: WorkflowIOValueTypeEnum.number },
      { label: 'Boolean', value: 'boolean', valueType: WorkflowIOValueTypeEnum.boolean },
      { label: 'Unknown', value: 'unknown' }
    ]
  }
];

describe('normalizeInputValue', () => {
  it('initializes unsupported or missing values as an editable empty wrapper', () => {
    expect(normalizeInputValue(undefined)).toEqual({ value: '' });
    expect(normalizeInputValue({ business: true })).toEqual({ value: '' });
  });
});

describe('parseToolParamsFormValue & getBoundTeamSecretId', () => {
  it('parses valid system, team, and manual configs while rejecting malformed payloads', () => {
    expect(parseToolParamsFormValue(undefined)).toBeUndefined();
    expect(parseToolParamsFormValue('not-an-object')).toBeUndefined();
    expect(parseToolParamsFormValue({ type: 'unknown' })).toBeUndefined();
    expect(parseToolParamsFormValue({ type: SystemToolSecretInputTypeEnum.system })).toEqual({
      type: SystemToolSecretInputTypeEnum.system
    });
    expect(
      parseToolParamsFormValue({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: '68ad85a7463006c963799a11'
      })
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: '68ad85a7463006c963799a11'
    });
    expect(
      parseToolParamsFormValue(
        { type: SystemToolSecretInputTypeEnum.manual, value: { apiKey: { value: 'sk-1' } } },
        [{ key: 'apiKey', label: 'API Key', inputType: 'secret' }]
      )
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: { apiKey: { value: 'sk-1' } }
    });
  });

  it('extracts team secretId only for valid team bindings', () => {
    expect(
      getBoundTeamSecretId({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: '68ad85a7463006c963799a11'
      })
    ).toBe('68ad85a7463006c963799a11');
    expect(
      getBoundTeamSecretId({ type: SystemToolSecretInputTypeEnum.team, secretId: '' })
    ).toBeUndefined();
    expect(
      getBoundTeamSecretId({ type: SystemToolSecretInputTypeEnum.manual, value: {} })
    ).toBeUndefined();
    expect(getBoundTeamSecretId(null)).toBeUndefined();
  });
});

describe('filterReferenceListByInputType', () => {
  it('filters reference outputs to the existing input type contract', () => {
    expect(
      filterReferenceListByInputType(referenceList, 'input')[0].children.map((item) => item.value)
    ).toEqual(['text', 'unknown']);
    expect(
      filterReferenceListByInputType(referenceList, 'numberInput')[0].children.map(
        (item) => item.value
      )
    ).toEqual(['number', 'unknown']);
    expect(
      filterReferenceListByInputType(referenceList, 'switch')[0].children.map((item) => item.value)
    ).toEqual(['boolean', 'unknown']);
  });
});

describe('SecretInputForm', () => {
  it('submits a required secret after switching from an empty manual value to a reference', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'https://fastgpt.test',
      pretendToBeVisual: true
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('localStorage', dom.window.localStorage);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Document', dom.window.Document);
    vi.stubGlobal('MutationObserver', dom.window.MutationObserver);
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    // 只验证凭据校验；避免 JSDOM 聚焦触发 React 的旧浏览器输入补丁。
    const focus = vi.spyOn(dom.window.HTMLElement.prototype, 'focus').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSubmit = vi.fn();

    try {
      await act(async () => {
        root.render(
          createElement(SecretInputForm, {
            referenceList,
            renderReference: ({ onSelect }) =>
              createElement(
                React.Fragment,
                null,
                createElement(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'select-reference',
                    onClick: () => onSelect(['node', 'token'])
                  },
                  'Select reference'
                ),
                createElement('button', {
                  type: 'button',
                  'data-testid': 'clear-reference',
                  onClick: () => onSelect(undefined)
                })
              ),
            inputConfig: {
              key: 'system_input_config',
              label: 'Config',
              renderTypeList: [],
              inputList: [
                { key: 'token', label: 'Token', inputType: 'secret', required: true },
                { key: 'count', label: 'Count', inputType: 'numberInput', required: true },
                { key: 'enabled', label: 'Enabled', inputType: 'switch', required: true }
              ],
              value: { type: 'manual', value: { count: { value: 0 }, enabled: { value: false } } }
            },
            formId: 'secret-form',
            onSubmit
          })
        );
      });

      const modeButton = container.querySelector('[data-testid="switch-mode"]');
      expect(modeButton).not.toBeNull();
      await act(async () => {
        modeButton?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });

      const referenceButton = container.querySelector('[data-testid="select-reference"]');
      expect(referenceButton).not.toBeNull();
      await act(async () => {
        referenceButton?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });

      const form = container.querySelector('form');
      expect(form).not.toBeNull();
      await act(async () => {
        form?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
        value: {
          token: { ref: ['node', 'token'] },
          count: { value: 0 },
          enabled: { value: false }
        }
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="clear-reference"]')?.click();
        form?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);

      // 回到手动模式必须清除 ref，并恢复空必填密码的校验。
      await act(async () => {
        container
          .querySelector('[data-testid="switch-mode"]')
          ?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });
      expect(container.querySelector<HTMLInputElement>('input[placeholder="Token"]')?.value).toBe(
        ''
      );
      await act(async () => {
        form?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      dom.window.close();
      focus.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('sanitizeImportedWorkflowSecrets', () => {
  it('clears unauthorized team secretIds and team-plugin system bindings while keeping accessible ones', async () => {
    const allowedSecretId = '68ad85a7463006c963799a21';
    const foreignSecretId = '68ad85a7463006c963799a22';
    const fetchSecretList = vi.fn().mockResolvedValue({
      mySecrets: [
        {
          id: allowedSecretId,
          name: 'My Key',
          isShared: false,
          isOwner: true,
          available: true,
          missingRequiredKeys: [],
          owner: { tmbId: 'tmb-1', name: 'Me', avatar: '' },
          createTime: '2026-12-01T00:00:00.000Z',
          updateTime: '2026-12-01T00:00:00.000Z'
        }
      ],
      teamSecrets: []
    });

    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'tool-foreign',
        name: 'Tool Foreign',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Config',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: foreignSecretId
            }
          }
        ],
        outputs: []
      },
      {
        nodeId: 'tool-allowed',
        name: 'Tool Allowed',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Config',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: allowedSecretId
            }
          }
        ],
        outputs: []
      },
      {
        nodeId: 'agent-node',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Tools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'systemTool-dalle3',
                source: 'system',
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.team,
                    secretId: foreignSecretId
                  }
                }
              },
              {
                id: 'systemTool-teamPlugin',
                source: 'teamId:team-1',
                config: {
                  [NodeInputKeyEnum.systemInputConfig]: {
                    type: SystemToolSecretInputTypeEnum.system
                  }
                }
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    const sanitized = await sanitizeImportedWorkflowSecrets({ nodes, fetchSecretList });

    // 同 (pluginId, source, version) 合并去重仅请求一次
    expect(fetchSecretList).toHaveBeenCalledTimes(1);
    expect(fetchSecretList).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'systemTool-dalle3',
        source: 'system'
      })
    );
    // 无权访问的跨团队 secretId 降级为显式未激活态
    expect(sanitized[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {}
    });
    expect(parseToolParamsFormValue(sanitized[0].inputs[0].value)).toBeUndefined();
    // 有权访问的 secretId 保留
    expect(sanitized[1].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: allowedSecretId
    });
    // Agent 子工具中的无权引用与团队插件 system 绑定均被降级为显式未激活态
    const agentTools = sanitized[2].inputs[0].value as Array<{ config: Record<string, unknown> }>;
    expect(agentTools[0].config[NodeInputKeyEnum.systemInputConfig]).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {}
    });
    expect(agentTools[1].config[NodeInputKeyEnum.systemInputConfig]).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {}
    });
  });

  it('rejects import fail-closed when fetchSecretList fails instead of silently clearing user secrets', async () => {
    const ownedSecretId = '68ad85a7463006c963799a12';
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'n-owned',
        name: 'Dalle3',
        flowNodeType: FlowNodeTypeEnum.tool,
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: 'Config',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: ownedSecretId
            }
          }
        ],
        outputs: []
      }
    ];
    const fetchSecretList = vi.fn().mockRejectedValue(new Error('network timeout'));

    await expect(sanitizeImportedWorkflowSecrets({ nodes, fetchSecretList })).rejects.toThrow(
      'network timeout'
    );
  });

  it('strips static encrypted ciphertexts across toolConfig, inputs, and agent selectedTools while preserving refs', async () => {
    const fetchSecretList = vi.fn();
    const nodes: StoreNodeItemType[] = [
      {
        nodeId: 'mcp-1',
        name: 'MCP',
        flowNodeType: FlowNodeTypeEnum.toolSet,
        inputs: [],
        outputs: [],
        toolConfig: {
          mcpToolSet: {
            url: 'https://mcp.example.com/sse',
            headerSecret: {
              Bearer: { secret: 'foreign-cipher' },
              Env: { ref: ['start', 'token'] }
            },
            toolList: []
          }
        }
      },
      {
        nodeId: 'http-1',
        name: 'HTTP',
        flowNodeType: FlowNodeTypeEnum.httpRequest468,
        inputs: [
          {
            key: NodeInputKeyEnum.headerSecret,
            label: 'headers',
            renderTypeList: [FlowNodeInputTypeEnum.custom],
            value: { Authorization: { secret: 'foreign-cipher' } }
          }
        ],
        outputs: []
      },
      {
        nodeId: 'agent-1',
        name: 'Agent',
        flowNodeType: FlowNodeTypeEnum.agent,
        inputs: [
          {
            key: NodeInputKeyEnum.selectedTools,
            label: 'Tools',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: [
              {
                id: 'mcp-inline',
                toolConfig: {
                  mcpTool: {
                    name: 'search',
                    description: 'search',
                    inputSchema: { type: 'object', properties: {} },
                    url: 'https://mcp.example.com/sse',
                    headerSecret: { Authorization: { secret: 'foreign-cipher' } }
                  }
                },
                config: {
                  [NodeInputKeyEnum.headerSecret]: { 'X-Api': { secret: 'foreign-cipher' } },
                  passwordField: { secret: 'foreign-cipher' }
                }
              }
            ]
          }
        ],
        outputs: []
      }
    ];

    const sanitized = await sanitizeImportedWorkflowSecrets({ nodes, fetchSecretList });

    expect(fetchSecretList).not.toHaveBeenCalled();
    expect(sanitized[0].toolConfig?.mcpToolSet).toMatchObject({
      headerSecret: {
        Bearer: { value: '' },
        Env: { ref: ['start', 'token'] }
      }
    });
    expect(sanitized[1].inputs[0].value).toEqual({
      Authorization: { value: '' }
    });
    const agentTools = sanitized[2].inputs[0].value as Array<any>;
    expect(agentTools[0].toolConfig.mcpTool.headerSecret).toEqual({
      Authorization: { value: '' }
    });
    expect(agentTools[0].config).toEqual({
      [NodeInputKeyEnum.headerSecret]: { 'X-Api': { value: '' } },
      passwordField: { value: '' }
    });
  });
});
