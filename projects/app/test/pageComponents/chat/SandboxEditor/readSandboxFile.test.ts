import { it, expect, vi } from 'vitest';
import { readSandboxFile } from '@/pageComponents/chat/SandboxEditor/api';
const fetchFile = vi.hoisted(() => vi.fn());
vi.mock('@/web/common/system/utils', () => ({ fetchApiResponse: fetchFile }));
vi.mock('@/web/common/api/request', () => ({ POST: vi.fn(), POSTRawFile: vi.fn() }));
it('keeps editor bytes on the file POST and sends only the share target for a visitor', async () => {
  const bytes = new Uint8Array([255, 0, 33, 13, 10]);
  fetchFile.mockResolvedValue(new Response(bytes));
  const body = {
    chatId: 'session',
    path: 'sample',
    outLinkAuthData: { shareId: 'link', outLinkUid: 'visitor' }
  };
  expect(await readSandboxFile({ ...body, appId: '507f1f77bcf86cd799439013' })).toEqual(bytes);
  expect(fetchFile).toHaveBeenCalledWith({ url: '/api/core/ai/sandbox/download', body });
});
