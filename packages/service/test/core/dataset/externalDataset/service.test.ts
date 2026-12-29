import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import type { ExternalDatasetDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';

const mocks = vi.hoisted(() => ({
  getExternalDatasetPluginDetail: vi.fn(),
  validateExternalDatasetPlugin: vi.fn(),
  listExternalDatasetRemoteDatasets: vi.fn(),
  encryptSecret: vi.fn((plain: string) => `enc:${plain}`),
  decryptSecret: vi.fn((cipher: string) => cipher.replace(/^enc:/, ''))
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset', () => ({
  getExternalDatasetPluginDetail: mocks.getExternalDatasetPluginDetail,
  validateExternalDatasetPlugin: mocks.validateExternalDatasetPlugin,
  listExternalDatasetRemoteDatasets: mocks.listExternalDatasetRemoteDatasets,
  listExternalDatasetPlugins: vi.fn(),
  getExternalDatasetDocument: vi.fn(),
  getExternalDatasetChunk: vi.fn(),
  downloadExternalDatasetDocument: vi.fn()
}));

vi.mock('@fastgpt/service/common/secret/aes256gcm', () => ({
  encryptSecret: mocks.encryptSecret,
  decryptSecret: mocks.decryptSecret
}));

import {
  buildExternalDatasetConfigForSave,
  listRemoteExternalDatasetsForConfig,
  validateExternalDatasetConfig
} from '@fastgpt/service/core/dataset/externalDataset/service';

const pluginDetail: ExternalDatasetDetailType = {
  pluginId: 'dify-dataset',
  source: 'system',
  type: 'externalDataset',
  version: '1.0.0',
  isLatestVersion: true,
  etag: 'etag-1',
  name: { en: 'Dify', 'zh-CN': 'Dify' },
  icon: 'dify.svg',
  description: { en: 'Dify external dataset adapter', 'zh-CN': 'Dify 外部知识库适配器' },
  supportedEvents: ['search', 'validate', 'listDatasets'],
  secretSchema: {
    type: 'object',
    required: ['baseUrl', 'apiKey'],
    properties: {
      baseUrl: { type: 'string' },
      apiKey: { type: 'string', isSecret: true }
    }
  },
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } }
};

describe('externalDataset service client secret cipher-object boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getExternalDatasetPluginDetail.mockResolvedValue({
      ...pluginDetail,
      supportedEvents: [...pluginDetail.supportedEvents]
    });
  });

  it('rejects client-submitted { secret } objects in buildExternalDatasetConfigForSave before encrypting', () => {
    expect(() =>
      buildExternalDatasetConfigForSave({
        incoming: {
          pluginId: 'dify-dataset',
          remoteDatasetId: 'kb-1',
          secrets: {
            baseUrl: 'https://dify.example.com',
            apiKey: { secret: 'forged-cipher-text' }
          }
        },
        pluginDetail: {
          ...pluginDetail,
          supportedEvents: [...pluginDetail.supportedEvents]
        }
      })
    ).toThrow(UserConfigError);
    expect(mocks.encryptSecret).not.toHaveBeenCalled();
  });

  it('rejects client-submitted { secret } objects in validateExternalDatasetConfig before decrypting or calling plugin', async () => {
    await expect(
      validateExternalDatasetConfig({
        pluginId: 'dify-dataset',
        secrets: {
          baseUrl: { secret: 'enc:leaked-ciphertext' },
          apiKey: 'plain-key'
        },
        teamId: 'team-1',
        tmbId: 'tmb-1'
      })
    ).rejects.toThrow(UserConfigError);

    expect(mocks.decryptSecret).not.toHaveBeenCalled();
    expect(mocks.validateExternalDatasetPlugin).not.toHaveBeenCalled();
  });

  it('rejects client-submitted { secret } objects in listRemoteExternalDatasetsForConfig before decrypting or calling plugin', async () => {
    await expect(
      listRemoteExternalDatasetsForConfig({
        pluginId: 'dify-dataset',
        secrets: {
          baseUrl: 'https://attacker.example.com',
          apiKey: { secret: 'enc:leaked-ciphertext' }
        },
        teamId: 'team-1',
        tmbId: 'tmb-1'
      })
    ).rejects.toThrow(UserConfigError);

    expect(mocks.decryptSecret).not.toHaveBeenCalled();
    expect(mocks.listExternalDatasetRemoteDatasets).not.toHaveBeenCalled();
  });
});
