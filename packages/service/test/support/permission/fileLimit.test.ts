import { expect, it, vi } from 'vitest';
import { getTeamFileSizeLimitBytes } from '@fastgpt/service/support/permission/fileLimit';

const getTeamFileUploadLimits = vi.hoisted(() => vi.fn());
vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({ getTeamFileUploadLimits }));

it('converts the resolved upload size from MB to bytes once', async () => {
  getTeamFileUploadLimits.mockResolvedValue({ maxUploadFileSize: 2048, maxUploadFileCount: 2 });

  await expect(getTeamFileSizeLimitBytes({ teamId: 'team-1' })).resolves.toBe(2048 * 1024 ** 2);
  expect(getTeamFileUploadLimits).toHaveBeenCalledExactlyOnceWith('team-1');
});
