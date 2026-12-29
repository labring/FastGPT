import { vi } from 'vitest';

export const mocks = {
  authChatTargetCrud: vi.fn(),
  findChatItemByDataId: vi.fn(),
  listChatItemResponseByDataIds: vi.fn(),
  findActiveSearchTargetById: vi.fn(),
  getExternalDatasetPluginDetail: vi.fn(),
  getExternalDatasetDocument: vi.fn(),
  getExternalDatasetChunk: vi.fn(),
  downloadExternalDatasetDocument: vi.fn(),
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
  getExternalDatasetChunk: mocks.getExternalDatasetChunk,
  downloadExternalDatasetDocument: mocks.downloadExternalDatasetDocument,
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
