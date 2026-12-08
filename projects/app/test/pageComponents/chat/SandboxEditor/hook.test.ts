import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { SANDBOX_SHELL_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import { SandboxUnavailableReasonEnum } from '@fastgpt/global/core/ai/sandbox/constants';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  post: vi.fn(),
  fetch: vi.fn()
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/web/common/api/request', () => ({ POST: mocks.post, POSTRawFile: vi.fn() }));
vi.mock('@fastgpt/web/common/auth/session', () => ({
  fetchWithSession: (...args: Parameters<typeof fetch>) => mocks.fetch(...args)
}));
vi.mock('@/pageComponents/chat/SandboxEditor/modal', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) => children ?? null
}));
vi.mock('@/web/core/chat/context/chatRecordContext', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    ChatRecordContext: createContext({
      chatRecords: [] as ChatItemMiniType[],
      isChatRecordsLoaded: false
    })
  };
});

import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import {
  useSandboxFileStore,
  useSandboxOpenGuard,
  useSandboxStatus
} from '@/pageComponents/chat/SandboxEditor/hook';

const RpcRequestSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional()
});
type RpcRequest = z.infer<typeof RpcRequestSchema>;
type RpcReply = { result?: unknown; error?: { code?: number; message: string } } | null;

class FakeWebSocket {
  static readonly OPEN = 1;
  static responder: (req: RpcRequest) => RpcReply = () => ({ result: {} });

  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;

  constructor() {
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(raw: string) {
    const req = RpcRequestSchema.parse(JSON.parse(raw) as unknown);
    const reply = FakeWebSocket.responder(req);
    if (!reply) return;
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.OPEN) return;
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: req.id, ...reply }) });
    });
  }

  close() {
    this.readyState = 3;
  }
}

describe('useSandboxFileStore failure toasts', () => {
  let dom: JSDOM;
  let root: Root;
  let store: ReturnType<typeof useSandboxFileStore>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const mountStore = async () => {
    const sandboxTarget = { skillId: 'skill-1' };
    const Harness = () => {
      store = useSandboxFileStore({ sandboxTarget, chatId: 'edit-debug' });
      return null;
    };
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(React.createElement(Harness)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('fetch', mocks.fetch);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.post.mockResolvedValue({
      wsUrl: 'ws://sandbox.local/fs?ticket=test',
      maxFileBytes: 10 * 1024 * 1024,
      workspaceRoot: '/home/sandbox/workspace',
      sessionWorkDirectory: '/home/sandbox/workspace'
    });
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    consoleErrorSpy.mockRestore();
    if (root) await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('toasts and rolls back the temporary tab when openFile fails', async () => {
    FakeWebSocket.responder = (req) => {
      if (req.method === 'fs/read_dir_recursive')
        return { result: { files: [], expandedPaths: [] } };
      if (req.method === 'fs/read_file' && req.params?.path === 'ok.txt') {
        return { result: { content: Buffer.from('ok').toString('base64'), etag: 'sha256:ok' } };
      }
      return { error: { code: -32603, message: 'Permission denied' } };
    };

    await mountStore();
    await act(async () => {
      await store.openFile('ok.txt');
      await store.openFile('broken.txt');
    });

    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
      title: 'chat:sandbox_open_file_failed',
      description: 'Permission denied',
      status: 'error'
    });
    expect(store.openedFiles.map((file) => file.path)).toEqual(['ok.txt']);
    expect(store.activeFilePath).toBe('ok.txt');
  });

  it('does not toast when an in-flight openFile is cancelled by unmount', async () => {
    FakeWebSocket.responder = (req) => {
      if (req.method === 'fs/read_dir_recursive')
        return { result: { files: [], expandedPaths: [] } };
      return null;
    };

    await mountStore();
    let pendingOpen!: Promise<void>;
    await act(async () => {
      pendingOpen = store.openFile('pending.txt');
    });
    await act(async () => {
      root.unmount();
      await pendingOpen;
    });

    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('does not toast when in-flight HTTP file reads fail after unmount', async () => {
    const resolveFetches: Array<(response: Response) => void> = [];
    mocks.fetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetches.push(resolve);
        })
    );
    FakeWebSocket.responder = (req) => {
      if (req.method === 'fs/read_dir_recursive') {
        return {
          result: {
            files: [
              {
                name: 'large.txt',
                path: 'large.txt',
                type: 'file',
                size: 6 * 1024 * 1024,
                level: 0
              }
            ],
            expandedPaths: []
          }
        };
      }
      return { error: { code: -32004, message: 'File too large' } };
    };

    await mountStore();
    let pendingLarge!: Promise<void>;
    let pendingFallback!: Promise<void>;
    await act(async () => {
      pendingLarge = store.openFile('large.txt');
      pendingFallback = store.openFile('fallback.txt');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(resolveFetches).toHaveLength(2);

    await act(async () => {
      root.unmount();
      resolveFetches.forEach((resolve) =>
        resolve(
          new Response(JSON.stringify({ code: 503, message: 'Service unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          })
        )
      );
      await Promise.all([pendingLarge, pendingFallback]);
    });

    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('toasts server error details and resets loading state when downloadCurrentFile fails', async () => {
    FakeWebSocket.responder = (req) => {
      if (req.method === 'fs/read_dir_recursive')
        return { result: { files: [], expandedPaths: [] } };
      return { result: { content: Buffer.from('ok').toString('base64'), etag: 'sha256:ok' } };
    };
    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 500, message: 'Sandbox offline' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    await mountStore();
    await act(async () => {
      await store.openFile('notes.txt');
    });
    await act(async () => {
      await store.downloadCurrentFile();
    });

    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
      title: 'chat:sandbox_download_failed',
      description: 'Sandbox offline',
      status: 'error'
    });
    expect(store.downloadingFile).toBe(false);
  });
});

describe('useSandboxStatus and useSandboxOpenGuard', () => {
  let dom: JSDOM;
  let root: Root | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('syncs topbar across disabled history, OFF -> ON / ON -> OFF -> ON recovery, and toasts on open', async () => {
    const target = { appId: '64f000000000000000000001', chatId: 'chat-1' };
    const sandboxRecord = (dataId: string, displayOnly?: boolean): ChatItemMiniType => ({
      dataId,
      obj: ChatRoleEnum.AI,
      value: [
        {
          ...(displayOnly ? { displayOnly: true } : {}),
          tools: [
            {
              id: dataId,
              toolName: 'Sandbox',
              toolAvatar: '',
              functionName: SANDBOX_SHELL_TOOL_NAME,
              params: '{}'
            }
          ]
        }
      ]
    });
    const ChatRecordProvider = ChatRecordContext.Provider as React.ComponentType<
      React.ProviderProps<any>
    >;
    let status!: ReturnType<typeof useSandboxStatus>;
    let guard!: ReturnType<typeof useSandboxOpenGuard>;
    // 保持稳定组件身份，验证同一挂载实例在状态切换与新记录到达时的真实行为。
    const Probe = ({ enabled }: { enabled: boolean }) => {
      status = useSandboxStatus({ ...target, enabled });
      guard = useSandboxOpenGuard(target);
      return null;
    };
    const mountedRoot = createRoot(document.createElement('div'));
    root = mountedRoot;
    const render = async (enabled: boolean, chatRecords: ChatItemMiniType[]) => {
      await act(async () =>
        mountedRoot.render(
          React.createElement(
            ChatRecordProvider,
            { value: { chatRecords, isChatRecordsLoaded: true } },
            React.createElement(Probe, { enabled })
          )
        )
      );
      await act(async () => new Promise((r) => setTimeout(r, 0)));
    };

    const r1 = sandboxRecord('r1');
    const r2 = sandboxRecord('r2');
    const r3 = sandboxRecord('r3');
    const disabledRes = {
      exists: false,
      unavailableReason: SandboxUnavailableReasonEnum.appDisabled
    };

    // 1. 同会话 OFF -> ON：空记录下打开开关缓存 appDisabled，displayOnly 子工具不触发重检，新根工具到达后恢复顶栏。
    await render(false, []);
    expect(status.sandboxExists).toBe(false);
    mocks.post.mockResolvedValueOnce(disabledRes);
    await render(true, []);
    await render(true, [sandboxRecord('child', true)]);
    expect(status.sandboxExists).toBe(false);
    expect(mocks.post).toHaveBeenCalledTimes(1);

    mocks.post.mockResolvedValueOnce({ exists: true });
    await render(true, [r1]);
    expect(status.sandboxExists).toBe(true);
    expect(mocks.post).toHaveBeenCalledTimes(2);

    // 2. ON -> OFF -> ON：历史已有根记录时，重开开关先隐藏；新根记录到达且服务端仍禁用则保持隐藏，恢复后显示且后续轮次不重复请求。
    await render(false, [r1]);
    expect(status.sandboxExists).toBe(false);
    mocks.post.mockResolvedValueOnce(disabledRes);
    await render(true, [r1]);
    expect(status.sandboxExists).toBe(false);

    mocks.post.mockResolvedValueOnce(disabledRes);
    await render(true, [r1, r2]);
    expect(status.sandboxExists).toBe(false);

    mocks.post.mockResolvedValueOnce({ exists: true });
    await render(true, [r1, r2, r3]);
    expect(status.sandboxExists).toBe(true);
    await render(true, [r1, r2, r3, sandboxRecord('r4')]);
    expect(mocks.post).toHaveBeenCalledTimes(5);

    // 3. 点击守卫在服务端返回 unavailableReason 时提示并阻止打开。
    mocks.post.mockResolvedValueOnce({
      exists: false,
      unavailableReason: SandboxUnavailableReasonEnum.teamPlanUnavailable
    });
    const onOpen = vi.fn();
    await expect(act(async () => guard.onOpenSandbox(onOpen))).resolves.toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
      status: 'warning',
      title: 'chat:sandbox_unavailable_toast'
    });
  });
});
