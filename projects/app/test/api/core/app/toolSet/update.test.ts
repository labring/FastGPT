import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { UpdateHttpToolsBodyType } from '@fastgpt/global/openapi/core/app/httpTools/api';
import type { UpdateMcpToolsBodyType } from '@fastgpt/global/openapi/core/app/mcpTools/api';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { MASKED_SECRET_VALUE } from '@fastgpt/global/common/secret/constants';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  runInTransaction: vi.fn(),
  updateAppPublishedVersion: vi.fn(),
  beforeUpdateAppFormat: vi.fn(),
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
  getAppDraftWorkflow: mocks.getAppDraftWorkflow,
  updateAppPublishedVersion: mocks.updateAppPublishedVersion
}));

vi.mock('@fastgpt/service/core/app/controller', () => ({
  beforeUpdateAppFormat: mocks.beforeUpdateAppFormat,
  updateParentFoldersUpdateTime: mocks.updateParentFoldersUpdateTime
}));

vi.mock('@fastgpt/service/common/secret/utils', () => ({
  encryptSecretValue: vi.fn((value) => value),
  storeSecretValue: vi.fn((value) => value)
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
    mocks.beforeUpdateAppFormat.mockResolvedValue(undefined);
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
    await expect(handler({ body } as ApiRequestProps<any>)).rejects.toBe(AppErrEnum.unExist);

    expect(mocks.updateAppPublishedVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        appId,
        resources: [],
        tx: activeTx
      })
    );
    expect(mocks.updateParentFoldersUpdateTime).not.toHaveBeenCalled();
  });

  it('hydrates MCP headerSecret when origin matches and rejects host changes', async () => {
    mocks.updateAppPublishedVersion.mockResolvedValue({ versionId });
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'mcp-1',
          toolConfig: {
            mcpToolSet: {
              url: 'https://mcp.example.com/v1/sse',
              headerSecret: { Authorization: { secret: 'stored-mcp-cipher' } },
              toolList: []
            }
          }
        }
      ]
    });

    await updateMcpTools(
      {
        body: {
          appId,
          url: 'https://mcp.example.com/v2/sse',
          headerSecret: { Authorization: { secret: MASKED_SECRET_VALUE } },
          toolList: []
        } as UpdateMcpToolsBodyType
      } as ApiRequestProps<any>,
      {} as any
    );

    expect(mocks.updateAppPublishedVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        nodes: expect.arrayContaining([
          expect.objectContaining({
            toolConfig: expect.objectContaining({
              mcpToolSet: expect.objectContaining({
                headerSecret: { Authorization: { secret: 'stored-mcp-cipher' } }
              })
            })
          })
        ])
      })
    );

    await expect(
      updateMcpTools(
        {
          body: {
            appId,
            url: 'https://evil.com/mcp',
            headerSecret: { Authorization: { secret: MASKED_SECRET_VALUE } },
            toolList: []
          } as UpdateMcpToolsBodyType
        } as ApiRequestProps<any>,
        {} as any
      )
    ).rejects.toThrow(UserConfigError);
  });

  it('hydrates HTTP toolset and per-tool secrets when origin matches and rejects //host overrides', async () => {
    mocks.updateAppPublishedVersion.mockResolvedValue({ versionId });
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'http-1',
          toolConfig: {
            httpToolSet: {
              baseUrl: 'https://api.example.com',
              headerSecret: { Authorization: { secret: 'stored-http-cipher' } },
              toolList: [
                {
                  name: 'getUser',
                  description: 'desc',
                  path: '/users',
                  method: 'GET',
                  headerSecret: { 'X-Tool': { secret: 'stored-tool-cipher' } }
                }
              ]
            }
          }
        }
      ]
    });

    await updateHttpTools(
      {
        body: {
          appId,
          baseUrl: 'https://api.example.com/v2',
          headerSecret: { Authorization: { secret: MASKED_SECRET_VALUE } },
          toolList: [
            {
              name: 'getUser',
              description: 'desc',
              path: '/v2/users',
              method: 'GET',
              headerSecret: { 'X-Tool': { secret: MASKED_SECRET_VALUE } }
            }
          ]
        } as UpdateHttpToolsBodyType
      } as ApiRequestProps<any>,
      {} as any
    );

    expect(mocks.updateAppPublishedVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        nodes: expect.arrayContaining([
          expect.objectContaining({
            toolConfig: expect.objectContaining({
              httpToolSet: expect.objectContaining({
                headerSecret: { Authorization: { secret: 'stored-http-cipher' } },
                toolList: [
                  expect.objectContaining({
                    headerSecret: { 'X-Tool': { secret: 'stored-tool-cipher' } }
                  })
                ]
              })
            })
          })
        ])
      })
    );

    await expect(
      updateHttpTools(
        {
          body: {
            appId,
            baseUrl: 'https://api.example.com',
            toolList: [
              {
                name: 'getUser',
                description: 'desc',
                path: '//evil.com/steal',
                method: 'GET',
                headerSecret: { 'X-Tool': { secret: MASKED_SECRET_VALUE } }
              }
            ]
          } as UpdateHttpToolsBodyType
        } as ApiRequestProps<any>,
        {} as any
      )
    ).rejects.toThrow(UserConfigError);
  });
});
