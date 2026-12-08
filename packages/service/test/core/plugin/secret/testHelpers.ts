import { vi } from 'vitest';
import type { PluginToolSecretRepository } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';

export type MockPluginToolSecretRepository = {
  [K in keyof PluginToolSecretRepository]: ReturnType<typeof vi.fn<PluginToolSecretRepository[K]>>;
};

export const createMockPluginToolSecretRepo = (
  overrides: Partial<MockPluginToolSecretRepository> = {}
): MockPluginToolSecretRepository => ({
  findById: vi.fn<PluginToolSecretRepository['findById']>().mockResolvedValue(null),
  findByIds: vi.fn<PluginToolSecretRepository['findByIds']>().mockResolvedValue([]),
  listAccessibleByTool: vi
    .fn<PluginToolSecretRepository['listAccessibleByTool']>()
    .mockResolvedValue([]),
  create: vi
    .fn<PluginToolSecretRepository['create']>()
    .mockRejectedValue(new Error('Unexpected create call')),
  updateByOwner: vi.fn<PluginToolSecretRepository['updateByOwner']>().mockResolvedValue(null),
  deleteByOwner: vi.fn<PluginToolSecretRepository['deleteByOwner']>().mockResolvedValue(false),
  ...overrides
});
