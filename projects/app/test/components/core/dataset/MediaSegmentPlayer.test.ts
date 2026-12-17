import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCollectionSource: vi.fn()
}));

vi.mock('@/web/core/dataset/api/collection', () => ({
  getCollectionSource: mocks.getCollectionSource
}));

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  buildMediaTimelineTracks,
  buildStitchedClipTimeline,
  mapMediaTimeToVirtualTime,
  mapVirtualTimeToClip
} from '@fastgpt/global/core/dataset/mediaTimeline';
import {
  getGlobalMediaAudioState,
  resetGlobalMediaAudioState,
  setGlobalMediaVolume,
  subscribeGlobalMediaAudioState,
  toggleGlobalMediaMute
} from '@/components/core/dataset/MediaSegmentPlayer/audioStore';
import {
  buildMediaUrlCacheKey,
  fetchCollectionMediaUrlDeduped,
  invalidateMediaUrlCache,
  resolveMediaUrlErrorKind
} from '@/components/core/dataset/MediaSegmentPlayer/useCollectionMediaUrl';

describe('MediaSegmentPlayer URL cache & in-flight deduplication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateMediaUrlCache();
  });

  it('deduplicates concurrent collection/read requests for the same collection and auth scope', async () => {
    let resolveRequest!: (value: { value: string }) => void;
    mocks.getCollectionSource.mockImplementation(
      () =>
        new Promise<{ value: string }>((resolve) => {
          resolveRequest = resolve;
        })
    );

    const auth = { appId: 'app-1', chatId: 'chat-1', chatItemDataId: 'item-1' };
    const p1 = fetchCollectionMediaUrlDeduped('col-1', auth);
    const p2 = fetchCollectionMediaUrlDeduped('col-1', auth);

    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(1);
    resolveRequest({ value: '/api/system/file/d/signed-demo.mp4' });

    const [u1, u2] = await Promise.all([p1, p2]);
    expect(u1).toBe('/api/system/file/d/signed-demo.mp4');
    expect(u2).toBe('/api/system/file/d/signed-demo.mp4');

    // Subsequent read hits cache without issuing another network request
    const u3 = await fetchCollectionMediaUrlDeduped('col-1', auth);
    expect(u3).toBe('/api/system/file/d/signed-demo.mp4');
    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(1);
  });

  it('evicts cached URL on invalidation so retries fetch a fresh signed URL', async () => {
    mocks.getCollectionSource
      .mockResolvedValueOnce({ value: '/api/system/file/d/v1.mp4' })
      .mockResolvedValueOnce({ value: '/api/system/file/d/v2.mp4' });

    const auth = { appId: 'app-1', chatId: 'chat-1', chatItemDataId: 'item-1' };
    expect(await fetchCollectionMediaUrlDeduped('col-2', auth)).toBe('/api/system/file/d/v1.mp4');

    invalidateMediaUrlCache(buildMediaUrlCacheKey('col-2', auth));
    expect(await fetchCollectionMediaUrlDeduped('col-2', auth)).toBe('/api/system/file/d/v2.mp4');
    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(2);
  });

  it('distinguishes cache keys across appId/skillId and outLink scopes', () => {
    const k1 = buildMediaUrlCacheKey('col-1', {
      appId: 'app-1',
      chatId: 'chat-1',
      chatItemDataId: 'item-1'
    });
    const k2 = buildMediaUrlCacheKey('col-1', {
      appId: 'app-2',
      chatId: 'chat-1',
      chatItemDataId: 'item-1'
    });
    const k3 = buildMediaUrlCacheKey('col-1', {
      appId: 'app-1',
      chatId: 'chat-1',
      chatItemDataId: 'item-1',
      outLinkAuthData: { shareId: 'share-1', outLinkUid: 'uid-1' }
    });
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
  });
});

describe('buildMediaTimelineTracks', () => {
  it('builds contiguous segment tracks without extra gap items when timestamps touch', () => {
    const tracks = buildMediaTimelineTracks(
      [
        {
          id: 's1',
          chunkIndex: 0,
          startSeconds: 0,
          endSeconds: 26,
          startTime: '00:00',
          endTime: '00:26'
        },
        {
          id: 's2',
          chunkIndex: 1,
          startSeconds: 26,
          endSeconds: 85,
          startTime: '00:26',
          endTime: '01:25'
        },
        {
          id: 's3',
          chunkIndex: 2,
          startSeconds: 85,
          endSeconds: 145,
          startTime: '01:25',
          endTime: '02:25'
        }
      ],
      145
    );

    expect(tracks.map((t) => ({ kind: t.kind, key: t.key, duration: t.duration }))).toEqual([
      { kind: 'segment', key: 's1', duration: 26 },
      { kind: 'segment', key: 's2', duration: 59 },
      { kind: 'segment', key: 's3', duration: 60 }
    ]);
  });

  it('inserts proportional gap tracks for leading, middle, and trailing unloaded ranges', () => {
    const tracks = buildMediaTimelineTracks(
      [
        {
          id: 's2',
          chunkIndex: 1,
          startSeconds: 100,
          endSeconds: 160,
          startTime: '01:40',
          endTime: '02:40'
        },
        {
          id: 's1',
          chunkIndex: 0,
          startSeconds: 20,
          endSeconds: 50,
          startTime: '00:20',
          endTime: '00:50'
        }
      ],
      200
    );

    expect(tracks.map((t) => ({ kind: t.kind, duration: t.duration }))).toEqual([
      { kind: 'gap', duration: 20 },
      { kind: 'segment', duration: 30 },
      { kind: 'gap', duration: 50 },
      { kind: 'segment', duration: 60 },
      { kind: 'gap', duration: 40 }
    ]);
  });
});

describe('buildStitchedClipTimeline & virtual-time mapping', () => {
  it('stitches non-contiguous cited clips without uncited gaps and maps times bi-directionally', () => {
    const timeline = buildStitchedClipTimeline(
      [
        {
          id: 'c2',
          chunkIndex: 19,
          startSeconds: 1620,
          endSeconds: 1710,
          startTime: '27:00',
          endTime: '28:30',
          title: '工作流节点版本控制'
        },
        {
          id: 'c1',
          chunkIndex: 10,
          startSeconds: 965,
          endSeconds: 1050,
          startTime: '16:05',
          endTime: '17:30',
          title: 'Agent V2 引用'
        }
      ],
      1820
    );

    expect(timeline.totalDuration).toBe(175);
    expect(
      timeline.clips.map((c) => ({
        id: c.segment.id,
        duration: c.duration,
        virtualStart: c.virtualStart,
        virtualEnd: c.virtualEnd
      }))
    ).toEqual([
      { id: 'c1', duration: 85, virtualStart: 0, virtualEnd: 85 },
      { id: 'c2', duration: 90, virtualStart: 85, virtualEnd: 175 }
    ]);

    // Virtual -> Media mapping across the seam
    expect(mapVirtualTimeToClip(timeline, 20)).toMatchObject({
      clip: { segment: { id: 'c1' } },
      mediaTime: 985
    });
    expect(mapVirtualTimeToClip(timeline, 85)).toMatchObject({
      clip: { segment: { id: 'c2' } },
      mediaTime: 1620
    });
    expect(mapVirtualTimeToClip(timeline, 175)).toMatchObject({
      clip: { segment: { id: 'c2' } },
      mediaTime: 1710
    });

    // Media -> Virtual mapping
    expect(mapMediaTimeToVirtualTime({ timeline, activeClipId: 'c1', mediaTime: 1000 })).toBe(35);
    expect(mapMediaTimeToVirtualTime({ timeline, activeClipId: 'c2', mediaTime: 1650 })).toBe(115);
  });

  it('clamps clip endSeconds to actual mediaDuration when model timestamp overshoots', () => {
    const timeline = buildStitchedClipTimeline(
      [
        {
          id: 'c1',
          chunkIndex: 0,
          startSeconds: 100,
          endSeconds: 200,
          startTime: '01:40',
          endTime: '03:20'
        }
      ],
      150
    );
    expect(timeline.totalDuration).toBe(50);
    expect(timeline.clips[0].endSeconds).toBe(150);
  });
});

describe('global media audio state sync', () => {
  beforeEach(() => {
    resetGlobalMediaAudioState();
  });

  it('broadcasts volume and mute updates to all subscribed players and restores volume on unmute', () => {
    const receivedA: Array<{ volume: number; isMuted: boolean }> = [];
    const receivedB: Array<{ volume: number; isMuted: boolean }> = [];
    const unsubA = subscribeGlobalMediaAudioState((state) => {
      receivedA.push({ volume: state.volume, isMuted: state.isMuted });
    });
    const unsubB = subscribeGlobalMediaAudioState((state) => {
      receivedB.push({ volume: state.volume, isMuted: state.isMuted });
    });

    setGlobalMediaVolume(0.36);
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.36,
      isMuted: false,
      lastNonZeroVolume: 0.36
    });

    toggleGlobalMediaMute();
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.36,
      isMuted: true,
      lastNonZeroVolume: 0.36
    });

    // Dragging volume while muted automatically cancels mute
    setGlobalMediaVolume(0.5);
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.5,
      isMuted: false,
      lastNonZeroVolume: 0.5
    });

    // Toggling mute twice restores the previous non-zero volume
    toggleGlobalMediaMute();
    toggleGlobalMediaMute();
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.5,
      isMuted: false
    });

    expect(receivedA).toEqual(receivedB);
    expect(receivedA.at(-1)).toEqual({ volume: 0.5, isMuted: false });

    unsubA();
    unsubB();
  });

  it('auto-mutes when volume is dragged to zero and restores previous non-zero volume on unmute', () => {
    setGlobalMediaVolume(0.42);
    setGlobalMediaVolume(0);
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0,
      isMuted: true,
      lastNonZeroVolume: 0.42
    });

    toggleGlobalMediaMute();
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.42,
      isMuted: false
    });
  });
});

describe('resolveMediaUrlErrorKind', () => {
  it('classifies deleted/missing collections and unauthorized access separately from playback errors', () => {
    expect(
      resolveMediaUrlErrorKind({ code: 404, statusText: DatasetErrEnum.unExistCollection })
    ).toBe('notFound');
    expect(resolveMediaUrlErrorKind({ code: 404 })).toBe('notFound');
    expect(resolveMediaUrlErrorKind({ statusText: CommonErrEnum.fileNotFound })).toBe('notFound');
    expect(
      resolveMediaUrlErrorKind({ code: 403, statusText: DatasetErrEnum.unAuthDatasetFile })
    ).toBe('unauthorized');
    expect(resolveMediaUrlErrorKind({ code: 401 })).toBe('unauthorized');
    expect(resolveMediaUrlErrorKind(new Error('network timeout'))).toBe('loadFailed');
    expect(resolveMediaUrlErrorKind(null)).toBe('loadFailed');
  });
});
