import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { vi } from 'vitest';

export const mocks = {
  authChatTargetCrud: vi.fn(),
  findChatItemByDataId: vi.fn(),
  listChatItemResponseByDataIds: vi.fn(),
  findActiveSearchTargetById: vi.fn(),
  getExternalDatasetPluginDetail: vi.fn(),
  getExternalDatasetDocument: vi.fn(),
  getExternalDatasetChunks: vi.fn(),
  decryptSecret: vi.fn((cipher: string) => cipher.replace(/^enc:/, ''))
};

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const repos = {
    ChatItemRepository: { findByDataId: mocks.findChatItemByDataId },
    ChatItemResponseRepository: { listByChatItemDataIds: mocks.listChatItemResponseByDataIds },
    DatasetRepository: { findActiveSearchTargetById: mocks.findActiveSearchTargetById }
  };
  return Object.entries(repos).reduce(
    (container, [tokenName, overrides]) =>
      createDalRepoContainerMock({ actual: container, tokenName, overrides }),
    actual
  );
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail,
  getExternalDatasetChunks: mocks.getExternalDatasetChunks,
  getExternalDatasetDocument: mocks.getExternalDatasetDocument
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  decryptSecret: mocks.decryptSecret
}));

export const teamId = '68ad85a7463006c963799a00';
export const tmbId = '68ad85a7463006c963799a02';
export const appId = '68ad85a7463006c963799a01';

export const baseSecretSchema = {
  type: 'object',
  required: ['baseUrl', 'apiKey'],
  properties: {
    baseUrl: { type: 'string' },
    apiKey: { type: 'string', isSecret: true }
  }
};

export const chatAuth = {
  teamId,
  tmbId,
  sourceType: ChatSourceTypeEnum.app,
  sourceId: appId,
  chat: { chatId: 'chat-1' },
  showCite: true,
  showFullText: true
};

export const outLinkAuth = {
  ...chatAuth,
  authType: AuthUserTypeEnum.outLink,
  sourceType: ChatSourceTypeEnum.workflowBuilder
};

export const quoteContext = (body: Record<string, unknown>) =>
  createNextHttpContext({ body: { appId, chatId: 'chat-1', chatItemDataId: 'item-1', ...body } });

export const searchResponseRows = (quoteList: object[], retrievalResults?: object[]) => [
  {
    _id: '68ad85a7463006c963799a10',
    chatItemDataId: 'item-1',
    data: {
      id: 'node-search-1',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      quoteList,
      ...(retrievalResults ? { retrievalResults } : {})
    }
  }
];

export const pluginDetail = (pluginId: string, supportedEvents: string[]) => ({
  pluginId,
  type: 'externalDataset',
  version: '1.0.0',
  supportedEvents,
  secretSchema: baseSecretSchema,
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
});
