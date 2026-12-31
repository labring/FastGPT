import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ReadPermissionVal, WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import jwt from 'jsonwebtoken';
import type { SandboxGetTicketResponse } from '@fastgpt/global/openapi/core/ai/sandbox/api';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';

const mocks = vi.hoisted(() => ({
  authSandboxRuntimeSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  getSandboxClient: vi.fn(),
  createDirectories: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@/service/core/sandbox/access', () => ({
  authSandboxRuntimeSession: mocks.authSandboxRuntimeSession
}));
vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient: mocks.getSandboxClient
}));

import handler from '@/pages/api/core/ai/sandbox/getTicket';

describe('sandbox getTicket API', () => {
  const appId = '64f000000000000000000001';
  const invoke = (body: Record<string, unknown>) =>
    handler({ body } as any, {} as any) as Promise<SandboxGetTicketResponse>;

  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().subservice.agentSandbox.proxy = {
      secret: 'ticket-secret-at-least-32-characters',
      wsUrl: 'wss://proxy.example.com',
      previewUrl: 'https://proxy.example.com'
    };
    getTestInstanceConfig().subservice.agentSandbox.common.storageSizeGi = 1;
    getTestInstanceConfig().subservice.agentSandbox.common.devStorageSizeGi = 3;
    mocks.authSandboxRuntimeSession.mockResolvedValue({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({
      sandboxId: 'user-sandbox-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      userId: 'user-1',
      chatId: 'chat-1'
    });
    mocks.createDirectories.mockResolvedValue(undefined);
    mocks.getSandboxClient.mockResolvedValue({
      opensandbox: {
        sandboxId: 'user-sandbox-1',
        workspaceClaimName: 'claim-1',
        createDirectories: mocks.createDirectories
      },
      getEventContext: () => ({
        sandboxId: 'user-sandbox-1',
        instanceId: 'remote-1',
        claimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        teamId: 'team-1',
        userId: 'user-1'
      }),
      runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      getRuntimePaths: () => ({
        workspaceRoot: '/workspace',
        runtimeSkillsRoot: '/workspace/projects',
        sessionWorkDirectory: '/workspace/sessions/chat-1'
      })
    });
  });

  it.each([
    {
      channel: 'fs',
      permission: undefined,
      expectedPermission: 'read',
      target: 'appId',
      proxy: 'wss://proxy.example.com',
      path: '/fs'
    },
    {
      channel: 'fs',
      permission: 'write',
      expectedPermission: 'write',
      target: 'appId',
      proxy: '  ws://proxy.example.com/prefix///?stale=1  ',
      path: '/prefix/fs'
    },
    {
      channel: 'terminal',
      permission: 'read',
      expectedPermission: 'write',
      target: 'skillId',
      proxy: 'wss://proxy.example.com/prefix/',
      path: '/prefix/terminal'
    }
  ] as const)(
    'returns a $channel URL with the resolved identity, permission and authoritative file limit',
    async (scenario) => {
      const sourceType =
        scenario.target === 'skillId' ? ChatSourceTypeEnum.skillEdit : ChatSourceTypeEnum.app;
      getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl = scenario.proxy;
      mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
        uid: 'user-1',
        teamId: 'team-1',
        sourceType,
        sourceId: appId
      });
      const result = await invoke({
        [scenario.target]: appId,
        chatId: 'chat-1',
        channel: scenario.channel,
        ...(scenario.permission && { permission: scenario.permission })
      });
      const url = new URL(result.wsUrl);
      const ticket = url.searchParams.get('ticket')!;
      const payload = jwt.verify(ticket, 'ticket-secret-at-least-32-characters') as jwt.JwtPayload;

      expect(result).toEqual({
        wsUrl: expect.any(String),
        maxFileBytes: (sourceType === ChatSourceTypeEnum.skillEdit ? 3 : 1) * 1024 ** 3,
        workspaceRoot: '/workspace',
        sessionWorkDirectory: '/workspace/sessions/chat-1'
      });
      expect(url.origin).toBe(new URL(scenario.proxy.trim()).origin);
      expect(url.pathname).toBe(scenario.path);
      expect(url.searchParams.has('stale')).toBe(false);
      expect(payload).toMatchObject({
        sourceType,
        sourceId: appId,
        userId: 'user-1',
        chatId: 'chat-1',
        teamId: 'team-1',
        channel: scenario.channel,
        permission: scenario.expectedPermission
      });
      expect(payload.exp! - payload.iat!).toBe(60);
      expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          per: scenario.expectedPermission === 'write' ? WritePermissionVal : ReadPermissionVal
        })
      );
      expect(mocks.getSandboxClient).toHaveBeenCalledWith(
        expect.objectContaining({ sandboxId: 'user-sandbox-1', chatId: 'chat-1' })
      );
      expect(mocks.createDirectories).toHaveBeenCalledWith(['/workspace/sessions/chat-1']);
    }
  );

  it('rejects terminal access outside skill edit sessions before authentication', async () => {
    await expect(invoke({ appId, chatId: 'chat-1', channel: 'terminal' })).rejects.toThrow(
      'only available'
    );
    expect(mocks.authSandboxRuntimeSession).not.toHaveBeenCalled();
  });

  it.each(['secret', 'wsUrl'] as const)(
    'rejects missing %s before accessing a sandbox',
    async (field) => {
      getTestInstanceConfig().subservice.agentSandbox.proxy[field] = '';
      await expect(invoke({ appId, chatId: 'chat-1', channel: 'fs' })).rejects.toThrow(
        'is not configured'
      );
      expect(mocks.authSandboxRuntimeSession).not.toHaveBeenCalled();
      expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    }
  );

  it('rejects a malformed proxy URL before preparing a sandbox', async () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl = 'wss://%invalid';
    await expect(invoke({ appId, chatId: 'chat-1', channel: 'fs' })).rejects.toThrow();
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
  });

  it('rejects malformed requests before authentication', async () => {
    await expect(invoke({ appId, chatId: 'chat-1', channel: 'unknown' })).rejects.toBeInstanceOf(
      ApiRequestInputParseError
    );
    expect(mocks.authSandboxRuntimeSession).not.toHaveBeenCalled();
  });

  it('does not prepare a sandbox when authentication fails', async () => {
    mocks.authSandboxRuntimeSession.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(invoke({ appId, chatId: 'chat-1', channel: 'fs' })).rejects.toThrow('Forbidden');
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
  });

  it('does not issue a connection when the current Chat directory cannot be prepared', async () => {
    mocks.createDirectories.mockRejectedValueOnce(new Error('mkdir failed'));
    await expect(invoke({ appId, chatId: 'chat-1', channel: 'fs' })).rejects.toThrow(
      'mkdir failed'
    );
  });

  it('maps ENOSPC from session directory creation to agentSandboxDiskQuotaExceeded with full attribution context', async () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    mocks.createDirectories.mockRejectedValueOnce(
      new Error('error accessing file: mkdir /workspace/sessions/chat-1: no space left on device')
    );

    try {
      await expect(invoke({ appId, chatId: 'chat-1', channel: 'fs' })).rejects.toThrowError(
        new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
      );
      expect(recordSpy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sandboxId: 'user-sandbox-1',
          claimName: 'claim-1',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          teamId: 'team-1',
          userId: 'user-1'
        })
      );
    } finally {
      recordSpy.mockRestore();
    }
  });
});
