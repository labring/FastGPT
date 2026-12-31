import { beforeEach, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import presignTempFile from '@/pages/api/common/file/presignTempFilePostUrl';
import presignSearchImage from '@/pages/api/core/dataset/file/presignSearchTestImage';

const mocks = vi.hoisted(() => ({
  getTeamFileUploadLimits: vi.fn(),
  assertUploadRateLimit: vi.fn(),
  createUploadAccessUrl: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: async () => ({ teamId: 'team-1', tmbId: 'member-1', userId: 'user-1' })
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: async () => ({ teamId: 'team-2', tmbId: 'member-2', userId: 'user-2' })
}));
vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamFileUploadLimits: mocks.getTeamFileUploadLimits
}));
vi.mock('@fastgpt/service/common/rateLimit/interface/upload', () => ({
  assertUploadRateLimit: mocks.assertUploadRateLimit
}));
vi.mock('@fastgpt/service/common/s3/buckets/private', () => ({
  S3PrivateBucket: class {
    createUploadAccessUrl = mocks.createUploadAccessUrl;
  }
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTeamFileUploadLimits.mockResolvedValue({ maxUploadFileSize: 17, maxUploadFileCount: 3 });
  mocks.createUploadAccessUrl.mockResolvedValue({
    uploadMode: 'single',
    url: 'https://storage.example.com/upload',
    headers: {},
    fields: {},
    key: 'temp/example.png',
    previewUrl: 'https://storage.example.com/preview'
  });
});

it.each([
  { handler: presignTempFile, team: 'team-1', identity: 'member-1', expiredHours: 1, body: {} },
  {
    handler: presignSearchImage,
    team: 'team-2',
    identity: 'user-2',
    expiredHours: 3,
    body: { datasetId: '507f1f77bcf86cd799439011' }
  }
])(
  'uses the authorized team limits when signing a temporary upload for $identity',
  async ({ handler, team, identity, expiredHours, body }) => {
    const { req, res } = createNextHttpContext({
      body: { ...body, filename: 'example.png', size: 1024 }
    });
    await handler(req, res);

    expect(mocks.getTeamFileUploadLimits).toHaveBeenCalledExactlyOnceWith(team);
    expect(mocks.assertUploadRateLimit).toHaveBeenCalledExactlyOnceWith({ identity, limit: 3 });
    expect(mocks.createUploadAccessUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ filename: 'example.png', size: 1024 }),
      expect.objectContaining({ maxFileSize: 17, expiredHours })
    );
  }
);
