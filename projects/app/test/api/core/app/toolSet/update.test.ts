import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { UpdateHttpToolsBodyType } from '@fastgpt/global/openapi/core/app/httpTools/api';
import type { UpdateMcpToolsBodyType } from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { decryptSecret, encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { TARGET_URL_CHANGED_ERROR } from '@fastgpt/service/core/app/httpTool/url';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  runInTransaction: vi.fn(),
  getAppPublishedWorkflow: vi.fn(),
  updateAppPublishedVersion: vi.fn(),
  formatAppWorkflowSecretsForStorage: vi.fn(),
  updateParentFoldersUpdateTime: vi.fn(),
  assertMCPUrlNotInternal: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mocks.runInTransaction
  };
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppPublishedWorkflow: mocks.getAppPublishedWorkflow,
  updateAppPublishedVersion: mocks.updateAppPublishedVersion
}));

vi.mock('@fastgpt/service/core/app/controller', () => ({
  formatAppWorkflowSecretsForStorage: mocks.formatAppWorkflowSecretsForStorage,
  updateParentFoldersUpdateTime: mocks.updateParentFoldersUpdateTime
}));

vi.mock('@fastgpt/service/common/secret/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/secret/utils')>())
}));

vi.mock('@fastgpt/service/core/app/mcp', () => ({
  assertMCPUrlNotInternal: mocks.assertMCPUrlNotInternal
}));

import updateHttpTools from '@/pages/api/core/app/httpTools/update';
import updateMcpTools from '@/pages/api/core/app/mcpTools/update';

const appId = '65f000000000000000000071';
const versionId = '65f000000000000000000072';

describe('tool set update handlers', () => {
  let managedTx: ReturnType<typeof createManagedDbSession> | undefined;
  let activeTx: DbSession;

  beforeEach(() => {
    vi.clearAllMocks();
    managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    activeTx = managedTx.session;
    mocks.authApp.mockResolvedValue({
      app: {
        _id: appId,
        name: 'Tool set',
        avatar: '',
        parentId: 'parent-id',
        publishedVersionId: versionId
      },
      teamId: 'team-id'
    });
    mocks.formatAppWorkflowSecretsForStorage.mockReturnValue(undefined);
    mocks.assertMCPUrlNotInternal.mockResolvedValue(undefined);
    mocks.runInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) =>
      fn(activeTx)
    );
    mocks.updateAppPublishedVersion.mockRejectedValue(AppErrEnum.unExist);
  });

  afterEach(() => {
    managedTx?.dispose('aborted');
    managedTx = undefined;
  });

  it.each([
    {
      name: 'HTTP',
      handler: updateHttpTools,
      body: { appId, toolList: [] } as UpdateHttpToolsBodyType
    },
    {
      name: 'MCP',
      handler: updateMcpTools,
      body: { appId, url: 'https://example.com/mcp', toolList: [] } as UpdateMcpToolsBodyType
    }
  ])('propagates a $name published-version update failure', async ({ handler, body }) => {
    const { req, res } = createNextHttpContext({ body });
    await expect(handler(req, res)).rejects.toBe(AppErrEnum.unExist);

    expect(mocks.updateAppPublishedVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        appId,
        resources: [],
        tx: activeTx
      })
    );
    expect(mocks.updateParentFoldersUpdateTime).not.toHaveBeenCalled();
  });

  it('reads and re-hydrates MCP headerSecret inside each transaction attempt instead of restoring stale pre-tx values', async () => {
    const oldCipher = encryptSecret('OLD-MCP-SECRET');
    const newCipher = encryptSecret('CONCURRENT-B-MCP-SECRET');
    let currentCipher = oldCipher;
    let attempt = 0;

    mocks.getAppPublishedWorkflow.mockImplementation(async ({ tx }) => {
      expect(tx).toBe(activeTx);
      return {
        nodes: [
          getMCPToolSetRuntimeNode({
            name: 'Tool set',
            url: 'https://example.com/mcp',
            toolList: [],
            headerSecret: { Authorization: { secret: currentCipher } }
          })
        ]
      };
    });

    mocks.runInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) => {
      // 模拟 B 在 A 开启事务前就已提交新密钥；第一次尝试写入冲突后再重试一次。
      currentCipher = newCipher;
      try {
        return await fn(activeTx);
      } catch {
        return await fn(activeTx);
      }
    });

    const writtenSecrets: string[] = [];
    mocks.updateAppPublishedVersion.mockImplementation(async ({ nodes, tx }) => {
      expect(tx).toBe(activeTx);
      attempt += 1;
      const secret = nodes[0]?.toolConfig?.mcpToolSet?.headerSecret?.Authorization?.secret;
      if (typeof secret === 'string') writtenSecrets.push(decryptSecret(secret));
      if (attempt === 1) {
        currentCipher = encryptSecret('RETRY-FRESH-MCP-SECRET');
        throw new Error('WriteConflict');
      }
      return versionId;
    });

    const mcpBody: UpdateMcpToolsBodyType = {
      appId,
      url: 'https://example.com/mcp',
      toolList: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }],
      headerSecret: { Authorization: { secret: SecretMaskedValue } }
    };
    const { req, res } = createNextHttpContext({ body: mcpBody });
    await updateMcpTools(req, res);

    expect(mocks.getAppPublishedWorkflow).toHaveBeenCalledTimes(2);
    expect(writtenSecrets).toEqual(['CONCURRENT-B-MCP-SECRET', 'RETRY-FRESH-MCP-SECRET']);
  });

  it('reads and re-hydrates HTTP headerSecret inside each transaction attempt on concurrent update and retry', async () => {
    const initialCipher = encryptSecret('OLD-HTTP-SECRET');
    let currentCipher = initialCipher;
    let attempt = 0;

    mocks.getAppPublishedWorkflow.mockImplementation(async ({ tx }) => {
      expect(tx).toBe(activeTx);
      return {
        nodes: [
          getHTTPToolSetRuntimeNode({
            name: 'Tool set',
            baseUrl: 'https://api.example.com/v1',
            headerSecret: { Authorization: { secret: currentCipher } },
            toolList: [
              {
                name: 'getItems',
                description: 'Get items',
                path: '/items',
                method: 'GET'
              }
            ]
          })
        ]
      };
    });

    mocks.runInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) => {
      currentCipher = encryptSecret('CONCURRENT-B-HTTP-SECRET');
      try {
        return await fn(activeTx);
      } catch {
        return await fn(activeTx);
      }
    });

    const writtenSecrets: string[] = [];
    mocks.updateAppPublishedVersion.mockImplementation(async ({ nodes, tx }) => {
      expect(tx).toBe(activeTx);
      attempt += 1;
      const secret = nodes[0]?.toolConfig?.httpToolSet?.headerSecret?.Authorization?.secret;
      if (typeof secret === 'string') writtenSecrets.push(decryptSecret(secret));
      if (attempt === 1) {
        currentCipher = encryptSecret('RETRY-FRESH-HTTP-SECRET');
        throw new Error('WriteConflict');
      }
      return versionId;
    });

    const httpBody: UpdateHttpToolsBodyType = {
      appId,
      baseUrl: 'https://api.example.com/v1',
      headerSecret: { Authorization: { secret: SecretMaskedValue } },
      toolList: [
        {
          name: 'getItems',
          description: 'Updated',
          path: '/items',
          method: 'GET'
        }
      ]
    };
    const { req, res } = createNextHttpContext({ body: httpBody });
    await updateHttpTools(req, res);

    expect(mocks.getAppPublishedWorkflow).toHaveBeenCalledTimes(2);
    expect(writtenSecrets).toEqual(['CONCURRENT-B-HTTP-SECRET', 'RETRY-FRESH-HTTP-SECRET']);
    expect(mocks.formatAppWorkflowSecretsForStorage).toHaveBeenCalledTimes(2);
  });

  it('rejects HTTP toolSet update when inheriting child path escapes saved baseUrl while parent headerSecret is masked', async () => {
    const savedCipher = encryptSecret('PARENT-HTTP-SECRET');
    mocks.getAppPublishedWorkflow.mockResolvedValue({
      nodes: [
        getHTTPToolSetRuntimeNode({
          name: 'Tool set',
          baseUrl: 'https://api.example.com/v1',
          headerSecret: { Authorization: { secret: savedCipher } },
          toolList: [
            {
              name: 'getItems',
              description: 'Get items',
              path: '/items',
              method: 'GET'
            }
          ]
        })
      ]
    });

    const httpBody: UpdateHttpToolsBodyType = {
      appId,
      baseUrl: 'https://api.example.com/v1',
      headerSecret: { Authorization: { secret: SecretMaskedValue } },
      toolList: [
        {
          name: 'getItems',
          description: 'Escaped',
          path: 'https://evil.example/steal',
          method: 'GET'
        }
      ]
    };
    const { req, res } = createNextHttpContext({ body: httpBody });
    await expect(updateHttpTools(req, res)).rejects.toThrow(TARGET_URL_CHANGED_ERROR);
    expect(mocks.updateAppPublishedVersion).not.toHaveBeenCalled();
  });
});
