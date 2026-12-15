import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';

const {
  createPluginToolSecretMock,
  updatePluginToolSecretMock,
  getPluginToolSecretDetailMock,
  getPluginToolSecretListMock,
  toastMock,
  userStoreState
} = vi.hoisted(() => ({
  createPluginToolSecretMock: vi.fn(),
  updatePluginToolSecretMock: vi.fn(),
  getPluginToolSecretDetailMock: vi.fn(),
  getPluginToolSecretListMock: vi.fn(),
  toastMock: vi.fn(),
  userStoreState: {
    tmbId: 'tmb-0'
  }
}));

vi.mock('@/web/core/plugin/team/api', () => ({
  createPluginToolSecret: createPluginToolSecretMock,
  updatePluginToolSecret: updatePluginToolSecretMock,
  getPluginToolSecretDetail: getPluginToolSecretDetailMock,
  getPluginToolSecretList: getPluginToolSecretListMock
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: { isPlus: true }
  })
}));

vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: {
      team: {
        teamId: 'team-1',
        tmbId: userStoreState.tmbId
      }
    }
  })
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: toastMock })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string) => key
  })
}));

vi.mock('@/components/support/permission/MemberManager/context', () => ({
  default: ({ children }: any) =>
    children({
      MemberListCard: () => React.createElement('div', { 'data-testid': 'member-list-card' }),
      onOpenManageModal: vi.fn()
    })
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: any) => React.createElement('span', { 'data-icon': name })
}));

vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: ({ label }: any) => React.createElement('span', { 'data-tip': label })
}));

import InlineSecretForm from '@/pageComponents/app/tool/ToolSecret/InlineSecretForm';

const inputList: InputConfigType[] = [
  {
    key: 'apiKey',
    label: 'API Key',
    inputType: 'secret',
    required: true
  },
  {
    key: 'endpoint',
    label: 'Endpoint',
    inputType: 'input',
    required: false
  }
];

const setNativeInputValue = (input: HTMLInputElement, value: string) => {
  input.value = value;
  Simulate.change(input, { target: input } as any);
};

const setupDom = () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/'
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Event', dom.window.Event);
  vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  return { dom, container };
};

describe('InlineSecretForm', () => {
  let testSeq = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    testSeq += 1;
    userStoreState.tmbId = `tmb-${testSeq}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves unsaved create draft across close/reopen and clears it after successful save', async () => {
    const { dom, container } = setupDom();
    const onSaved = vi.fn();
    createPluginToolSecretMock.mockResolvedValue({
      id: 'sec-new',
      name: 'Draft Key',
      isShared: false,
      isOwner: true,
      available: true,
      missingRequiredKeys: [],
      owner: { tmbId: 'tmb-1', name: 'A', avatar: '' },
      createTime: '2026-12-01T00:00:00.000Z',
      updateTime: '2026-12-01T00:00:00.000Z'
    });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(InlineSecretForm, {
            toolId: 'systemTool-dalle3',
            source: 'system',
            inputList,
            onCancel: vi.fn(),
            onSaved
          })
        );
      });

      const nameInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="app:tool_secret_name_placeholder"]'
      )!;
      const apiKeyInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="API Key"]'
      )!;

      await act(async () => {
        setNativeInputValue(nameInput, 'Draft Key');
        setNativeInputValue(apiKeyInput, 'sk-draft-123');
      });

      // 关闭（卸载）后重新打开新增表单，上次未保存草稿应自动恢复。
      await act(async () => {
        root.unmount();
      });
      const root2 = createRoot(container);
      try {
        await act(async () => {
          root2.render(
            React.createElement(InlineSecretForm, {
              toolId: 'systemTool-dalle3',
              source: 'system',
              inputList,
              onCancel: vi.fn(),
              onSaved
            })
          );
        });

        const reopenedName = container.querySelector<HTMLInputElement>(
          'input[placeholder="app:tool_secret_name_placeholder"]'
        )!;
        const reopenedKey = container.querySelector<HTMLInputElement>(
          'input[placeholder="API Key"]'
        )!;
        expect(reopenedName.value).toBe('Draft Key');
        expect(reopenedKey.value).toBe('sk-draft-123');

        // 点击保存后提交成功并清空草稿。
        const saveButton = Array.from(container.querySelectorAll('button')).find(
          (btn) => btn.textContent?.trim() === 'common:Save'
        )!;
        await act(async () => {
          saveButton.click();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(createPluginToolSecretMock).toHaveBeenCalledWith(
          expect.objectContaining({
            toolId: 'systemTool-dalle3',
            name: 'Draft Key',
            secretsVal: { apiKey: 'sk-draft-123' }
          })
        );
        expect(onSaved).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => root2.unmount());
      }

      // 保存成功后再次打开新增表单，草稿应已被清除。
      const root3 = createRoot(container);
      try {
        await act(async () => {
          root3.render(
            React.createElement(InlineSecretForm, {
              toolId: 'systemTool-dalle3',
              source: 'system',
              inputList,
              onCancel: vi.fn(),
              onSaved
            })
          );
        });
        expect(
          container.querySelector<HTMLInputElement>(
            'input[placeholder="app:tool_secret_name_placeholder"]'
          )?.value
        ).toBe('');
      } finally {
        await act(async () => root3.unmount());
      }
    } finally {
      container.remove();
      dom.window.close();
    }
  });

  it('blocks saving and marks required fields invalid when name or required secret is missing', async () => {
    const { dom, container } = setupDom();
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(InlineSecretForm, {
            toolId: 'systemTool-dalle3',
            source: 'system',
            inputList,
            onCancel: vi.fn(),
            onSaved: vi.fn()
          })
        );
      });

      const saveButton = Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'common:Save'
      )!;
      await act(async () => {
        saveButton.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(createPluginToolSecretMock).not.toHaveBeenCalled();
      expect(
        container
          .querySelector('input[placeholder="app:tool_secret_name_placeholder"]')
          ?.getAttribute('aria-invalid')
      ).toBe('true');
      expect(
        container.querySelector('input[placeholder="API Key"]')?.getAttribute('aria-invalid')
      ).toBe('true');
    } finally {
      await act(async () => root.unmount());
      container.remove();
      dom.window.close();
    }
  });

  it('discards unsaved edits on close/reopen in edit mode without polluting create draft', async () => {
    const { dom, container } = setupDom();
    getPluginToolSecretDetailMock.mockResolvedValue({
      id: 'sec-1',
      name: 'Original Name',
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        endpoint: 'https://orig.example.com'
      },
      collaborators: []
    });

    const root1 = createRoot(container);
    try {
      await act(async () => {
        root1.render(
          React.createElement(InlineSecretForm, {
            toolId: 'systemTool-dalle3',
            source: 'system',
            secretId: 'sec-1',
            inputList,
            onCancel: vi.fn(),
            onSaved: vi.fn()
          })
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const nameInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="app:tool_secret_name_placeholder"]'
      )!;
      expect(nameInput.value).toBe('Original Name');
      expect(container.textContent).toContain('common:had_auth_value');

      // 修改后不保存直接关闭（卸载）。
      await act(async () => {
        setNativeInputValue(nameInput, 'Unsaved Edit Name');
      });
      await act(async () => {
        root1.unmount();
      });

      // 重新打开编辑，仍应恢复为后端原值。
      const root2 = createRoot(container);
      try {
        await act(async () => {
          root2.render(
            React.createElement(InlineSecretForm, {
              toolId: 'systemTool-dalle3',
              source: 'system',
              secretId: 'sec-1',
              inputList,
              onCancel: vi.fn(),
              onSaved: vi.fn()
            })
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(
          container.querySelector<HTMLInputElement>(
            'input[placeholder="app:tool_secret_name_placeholder"]'
          )?.value
        ).toBe('Original Name');
      } finally {
        await act(async () => root2.unmount());
      }
    } finally {
      container.remove();
      dom.window.close();
    }
  });

  it('submits incremental edit payloads (rename-only, single-field clear, and minimal no-op)', async () => {
    const secretId = createEntityId();
    const collaboratorTmbId = createEntityId();
    getPluginToolSecretDetailMock.mockResolvedValue({
      id: secretId,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Production Key',
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        endpoint: 'https://api.example.com'
      },
      collaborators: [{ tmbId: collaboratorTmbId, name: 'Bob' }],
      createTime: new Date().toISOString(),
      updateTime: new Date().toISOString()
    });
    updatePluginToolSecretMock.mockResolvedValue({
      id: secretId,
      name: 'Production Key'
    });

    const runEditScenario = async (mutate?: (container: HTMLElement) => Promise<void>) => {
      const { dom, container } = setupDom();
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            React.createElement(InlineSecretForm, {
              toolId: 'systemTool-dalle3',
              source: 'system',
              version: '1.0.0',
              inputList,
              secretId,
              onCancel: vi.fn(),
              onSaved: vi.fn()
            })
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        if (mutate) {
          await mutate(container);
        }

        const saveButton = Array.from(container.querySelectorAll('button')).find(
          (btn) => btn.textContent?.trim() === 'common:Save'
        )!;
        await act(async () => {
          saveButton.click();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
        dom.window.close();
      }
    };

    // 1. 仅改名：不携带 collaborators 与 secretsVal
    await runEditScenario(async (container) => {
      const nameInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="app:tool_secret_name_placeholder"]'
      )!;
      await act(async () => {
        setNativeInputValue(nameInput, 'Renamed Key');
      });
    });
    expect(updatePluginToolSecretMock).toHaveBeenLastCalledWith({
      id: secretId,
      version: '1.0.0',
      name: 'Renamed Key'
    });

    // 2. 仅清空单个明文字段：只携带变更 key，省略未修改的脱敏 apiKey、name、collaborators
    await runEditScenario(async (container) => {
      const endpointInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="Endpoint"]'
      )!;
      await act(async () => {
        setNativeInputValue(endpointInput, '');
      });
    });
    expect(updatePluginToolSecretMock).toHaveBeenLastCalledWith({
      id: secretId,
      version: '1.0.0',
      secretsVal: {
        endpoint: null
      }
    });

    // 3. 未做任何修改直接保存：仅发送最小 { id, version } 负载
    await runEditScenario();
    expect(updatePluginToolSecretMock).toHaveBeenLastCalledWith({
      id: secretId,
      version: '1.0.0'
    });
  });

  it('supports unprefixed hyphenated toolId in draft key and notifies invalidation listeners on edit save', async () => {
    const secretId = createEntityId();
    const onSaved = vi.fn();
    getPluginToolSecretDetailMock.mockResolvedValue({
      id: secretId,
      pluginId: 'qa-pr8787-hyph-sec',
      source: 'system',
      name: 'Hyphen Key',
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue
      },
      collaborators: [],
      createTime: new Date().toISOString(),
      updateTime: new Date().toISOString()
    });
    updatePluginToolSecretMock.mockResolvedValue({
      id: secretId,
      name: 'Hyphen Key'
    });

    const { useInvalidTeamSecretsMap } =
      await import('@/pageComponents/app/tool/ToolSecret/useInvalidTeamSecretsMap');
    getPluginToolSecretListMock
      .mockResolvedValueOnce({
        mySecrets: [],
        teamSecrets: [],
        selectedSecretStatus: {
          id: secretId,
          exists: true,
          available: false,
          missingRequiredKeys: ['apiKey']
        }
      })
      .mockResolvedValueOnce({
        mySecrets: [],
        teamSecrets: [],
        selectedSecretStatus: {
          id: secretId,
          exists: true,
          available: true,
          missingRequiredKeys: []
        }
      });

    const targets = [
      {
        key: 'node-1',
        toolId: 'qa-pr8787-hyph-sec',
        source: 'system',
        version: '0.2.0',
        secretId
      }
    ];
    let latestInvalidMap: Record<string, boolean> = {};
    const Observer = () => {
      latestInvalidMap = useInvalidTeamSecretsMap({ targets, appId: 'app-1' });
      return null;
    };

    const { dom, container } = setupDom();
    const root = createRoot(container);
    try {
      // 1. 挂载 Observer（校验初始失效态）与新建态的 InlineSecretForm（带连字符无前缀 toolId 不应抛错）
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Observer),
            React.createElement(InlineSecretForm, {
              toolId: 'qa-pr8787-hyph-sec',
              source: 'system',
              version: '0.2.0',
              inputList,
              onCancel: vi.fn(),
              onSaved: vi.fn()
            })
          )
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(latestInvalidMap).toEqual({ 'node-1': true });

      // 2. 切换为编辑同一个 secretId 并保存成功后，应自动通知 Observer 重新校验并清除失效态
      await act(async () => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Observer),
            React.createElement(InlineSecretForm, {
              toolId: 'qa-pr8787-hyph-sec',
              source: 'system',
              version: '0.2.0',
              inputList,
              secretId,
              onCancel: vi.fn(),
              onSaved
            })
          )
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const saveButton = Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'common:Save'
      )!;
      await act(async () => {
        saveButton.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(getPluginToolSecretListMock).toHaveBeenCalledTimes(2);
      expect(latestInvalidMap).toEqual({ 'node-1': false });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      dom.window.close();
    }
  });
});
