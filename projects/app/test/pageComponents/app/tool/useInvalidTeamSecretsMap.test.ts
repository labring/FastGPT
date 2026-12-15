import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';

const { getPluginToolSecretListMock } = vi.hoisted(() => ({
  getPluginToolSecretListMock: vi.fn()
}));

vi.mock('@/web/core/plugin/team/api', () => ({
  getPluginToolSecretList: getPluginToolSecretListMock
}));

import {
  notifyTeamSecretMutated,
  useInvalidTeamSecretsMap,
  type BoundTeamSecretTarget
} from '@/pageComponents/app/tool/ToolSecret/useInvalidTeamSecretsMap';

const setupDom = () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/'
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  return { dom, container };
};

describe('useInvalidTeamSecretsMap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes only when the bound secretId is mutated and cleans up its listener on unmount', async () => {
    const boundSecretId = createEntityId();
    const unrelatedSecretId = createEntityId();
    const targets: BoundTeamSecretTarget[] = [
      {
        key: 'node-1',
        toolId: 'systemTool-qa-pr8787-hyph-sec',
        source: 'system',
        version: '0.2.0',
        secretId: boundSecretId
      }
    ];

    getPluginToolSecretListMock
      .mockResolvedValueOnce({
        mySecrets: [],
        teamSecrets: [],
        selectedSecretStatus: {
          id: boundSecretId,
          exists: true,
          available: false,
          missingRequiredKeys: ['extra_token']
        }
      })
      .mockResolvedValueOnce({
        mySecrets: [],
        teamSecrets: [],
        selectedSecretStatus: {
          id: boundSecretId,
          exists: true,
          available: true,
          missingRequiredKeys: []
        }
      });

    let latestMap: Record<string, boolean> = {};
    const Harness = ({ items }: { items: BoundTeamSecretTarget[] }) => {
      latestMap = useInvalidTeamSecretsMap({ targets: items, appId: 'app-1' });
      return null;
    };

    const { dom, container } = setupDom();
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement(Harness, { items: targets }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // 1. 初始加载标记为失效
      expect(getPluginToolSecretListMock).toHaveBeenCalledTimes(1);
      expect(latestMap).toEqual({ 'node-1': true });

      // 2. 其他无关密钥变更不会触发重新校验
      await act(async () => {
        notifyTeamSecretMutated(unrelatedSecretId);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getPluginToolSecretListMock).toHaveBeenCalledTimes(1);
      expect(latestMap).toEqual({ 'node-1': true });

      // 3. 绑定的同一个 secretId 被更新后（即使 targets/checkKey 未变化），立即触发重新校验并恢复有效态
      await act(async () => {
        notifyTeamSecretMutated(boundSecretId.toUpperCase());
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getPluginToolSecretListMock).toHaveBeenCalledTimes(2);
      expect(latestMap).toEqual({ 'node-1': false });

      // 4. 卸载后监听器已清理，再次通知不再触发请求
      await act(async () => {
        root.unmount();
      });
      await act(async () => {
        notifyTeamSecretMutated(boundSecretId);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getPluginToolSecretListMock).toHaveBeenCalledTimes(2);
    } finally {
      container.remove();
      dom.window.close();
    }
  });
});
