import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/web/common/api/request';
import {
  getInitChatInfo,
  getInitOutLinkChatInfo,
  postOutLinkBrandTrack,
  postStopV2Chat
} from '@/web/core/chat/api';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { PushTrackBodySchema } from '@fastgpt/global/openapi/common/other/api';

vi.mock('@/web/common/api/request', () => ({
  DELETE: vi.fn(),
  GET: vi.fn(),
  POST: vi.fn(async () => undefined),
  PUT: vi.fn()
}));

describe('postOutLinkBrandTrack', () => {
  it('sends a valid outlink event to the unified tracking endpoint', async () => {
    const body = {
      authType: 'outLink' as const,
      event: TrackEnum.shareBrandExposure,
      eventId: 'page-exposure-id',
      outLinkAuthData: { shareId: 'share', outLinkUid: 'visitor' }
    };

    await postOutLinkBrandTrack(body);

    expect(POST).toHaveBeenCalledWith({
      url: '/common/tracks/push',
      data: body,
      config: { timeout: 10000 }
    });
    expect(PushTrackBodySchema.safeParse(body).success).toBe(true);
  });
});

describe('chat init and stop read boundaries', () => {
  beforeEach(() => vi.clearAllMocks());

  it('normalizes unknown numeric chatGenerateStatus to done and rejects null envelopes', async () => {
    vi.mocked(GET).mockResolvedValueOnce({
      appId: 'app-1',
      title: 'Test',
      chatGenerateStatus: 99,
      app: { name: 'App', intro: '', type: 'simple', pluginInputs: [] }
    });
    const init = await getInitChatInfo({ appId: 'app-1', chatId: 'c1' });
    expect(init.chatGenerateStatus).toBe(ChatGenerateStatusEnum.done);

    vi.mocked(GET).mockResolvedValueOnce({
      appId: 'app-1',
      title: 'OutLink',
      app: { name: 'App', intro: '', type: 'simple', pluginInputs: [] }
    });
    const outLinkInit = await getInitOutLinkChatInfo({
      chatId: 'c1',
      outLinkAuthData: { shareId: 's1', outLinkUid: 'u1' }
    });
    expect(outLinkInit.chatGenerateStatus).toBeUndefined();

    vi.mocked(POST).mockResolvedValueOnce({
      success: true,
      completed: false,
      chatGenerateStatus: 2
    });
    const stopped = await postStopV2Chat({ appId: 'app-1', chatId: 'c1' });
    expect(stopped.chatGenerateStatus).toBe(ChatGenerateStatusEnum.done);

    vi.mocked(GET).mockResolvedValueOnce(null);
    await expect(getInitChatInfo({ appId: 'app-1', chatId: 'c1' })).rejects.toThrow(TypeError);
    vi.mocked(POST).mockResolvedValueOnce(null);
    await expect(postStopV2Chat({ appId: 'app-1', chatId: 'c1' })).rejects.toThrow(TypeError);
  });
});
