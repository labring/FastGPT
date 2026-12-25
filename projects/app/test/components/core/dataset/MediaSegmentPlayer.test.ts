import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCollectionSource: vi.fn()
}));

vi.mock('@/web/core/dataset/api/collection', () => ({
  getCollectionSource: mocks.getCollectionSource
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  buildMediaTimelineTracks,
  buildStitchedClipTimeline,
  mapMediaTimeToVirtualTime,
  mapVirtualTimeToClip,
  normalizeMediaSegmentRanges,
  resolveMediaSegmentBounds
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
import {
  classifyMediaElementError,
  isVideoTrackUnplayable,
  MediaPlaybackFallbackBar,
  resolveMediaFallbackActions
} from '@/components/core/dataset/MediaSegmentPlayer/MediaPlaybackFallbackBar';
import { SegmentTrackBar } from '@/components/core/dataset/MediaSegmentPlayer/SegmentTrackBar';
import { resolveEndBoundaryAction } from '@/components/core/dataset/MediaSegmentPlayer/useMediaPlaybackEngine';
import {
  resolveVideoStageLayout,
  VideoPlayerView
} from '@/components/core/dataset/MediaSegmentPlayer/VideoPlayerView';

const seg = (id: string, chunkIndex: number, startSeconds: number, endSeconds: number) => ({
  id,
  chunkIndex,
  startSeconds,
  endSeconds
});

describe('MediaSegmentPlayer URL cache & error classification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateMediaUrlCache();
  });

  it('deduplicates concurrent requests, serves cache, evicts on invalidation, and scopes cache keys', async () => {
    let resolveRequest!: (value: { value: string }) => void;
    mocks.getCollectionSource.mockImplementationOnce(
      () =>
        new Promise<{ value: string }>((resolve) => {
          resolveRequest = resolve;
        })
    );

    const auth = { appId: 'app-1', chatId: 'chat-1', chatItemDataId: 'item-1' };
    const p1 = fetchCollectionMediaUrlDeduped('col-1', auth);
    const p2 = fetchCollectionMediaUrlDeduped('col-1', auth);
    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(1);
    resolveRequest({ value: '/api/system/file/d/v1.mp4' });
    expect(await Promise.all([p1, p2])).toEqual([
      '/api/system/file/d/v1.mp4',
      '/api/system/file/d/v1.mp4'
    ]);
    expect(await fetchCollectionMediaUrlDeduped('col-1', auth)).toBe('/api/system/file/d/v1.mp4');
    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(1);

    mocks.getCollectionSource.mockResolvedValueOnce({ value: '/api/system/file/d/v2.mp4' });
    invalidateMediaUrlCache(buildMediaUrlCacheKey('col-1', auth));
    expect(await fetchCollectionMediaUrlDeduped('col-1', auth)).toBe('/api/system/file/d/v2.mp4');
    expect(mocks.getCollectionSource).toHaveBeenCalledTimes(2);

    const baseKey = buildMediaUrlCacheKey('col-1', auth);
    expect(baseKey).not.toBe(buildMediaUrlCacheKey('col-1', { ...auth, appId: 'app-2' }));
    expect(baseKey).not.toBe(
      buildMediaUrlCacheKey('col-1', {
        ...auth,
        outLinkAuthData: { shareId: 'share-1', outLinkUid: 'uid-1' }
      })
    );
  });

  it('classifies URL fetch errors into notFound, unauthorized, and loadFailed', () => {
    expect(
      resolveMediaUrlErrorKind({ code: 404, statusText: DatasetErrEnum.unExistCollection })
    ).toBe('notFound');
    expect(resolveMediaUrlErrorKind({ statusText: CommonErrEnum.fileNotFound })).toBe('notFound');
    expect(
      resolveMediaUrlErrorKind({ code: 403, statusText: DatasetErrEnum.unAuthDatasetFile })
    ).toBe('unauthorized');
    expect(resolveMediaUrlErrorKind({ code: 401 })).toBe('unauthorized');
    expect(resolveMediaUrlErrorKind(new Error('network timeout'))).toBe('loadFailed');
    expect(resolveMediaUrlErrorKind(null)).toBe('loadFailed');
  });
});

describe('media timeline & stitched clip mapping', () => {
  it('builds contiguous tracks without gaps and inserts proportional gaps for unloaded ranges', () => {
    const contiguous = buildMediaTimelineTracks(
      [seg('s1', 0, 0, 26), seg('s2', 1, 26, 85), seg('s3', 2, 85, 145)],
      145
    );
    expect(contiguous.map((t) => ({ kind: t.kind, key: t.key, duration: t.duration }))).toEqual([
      { kind: 'segment', key: 's1', duration: 26 },
      { kind: 'segment', key: 's2', duration: 59 },
      { kind: 'segment', key: 's3', duration: 60 }
    ]);

    const gapped = buildMediaTimelineTracks([seg('s2', 1, 100, 160), seg('s1', 0, 20, 50)], 200);
    expect(gapped.map((t) => ({ kind: t.kind, duration: t.duration }))).toEqual([
      { kind: 'gap', duration: 20 },
      { kind: 'segment', duration: 30 },
      { kind: 'gap', duration: 50 },
      { kind: 'segment', duration: 60 },
      { kind: 'gap', duration: 40 }
    ]);
  });

  it('stitches non-contiguous clips bi-directionally and clamps overshooting endSeconds to mediaDuration', () => {
    const timeline = buildStitchedClipTimeline(
      [seg('c2', 19, 1620, 1710), seg('c1', 10, 965, 1050)],
      1820
    );
    expect(timeline.totalDuration).toBe(175);
    expect(mapVirtualTimeToClip(timeline, 20)).toMatchObject({
      clip: { segment: { id: 'c1' } },
      mediaTime: 985
    });
    expect(mapVirtualTimeToClip(timeline, 85)).toMatchObject({
      clip: { segment: { id: 'c2' } },
      mediaTime: 1620
    });
    expect(mapMediaTimeToVirtualTime({ timeline, activeClipId: 'c1', mediaTime: 1000 })).toBe(35);
    expect(mapMediaTimeToVirtualTime({ timeline, activeClipId: 'c2', mediaTime: 1650 })).toBe(115);

    const clamped = buildStitchedClipTimeline([seg('c1', 0, 100, 200)], 150);
    expect(clamped.totalDuration).toBe(50);
    expect(clamped.clips[0].endSeconds).toBe(150);
  });

  it('keeps full, slice, and stitched clips identical for missing-end, inverted, overlapping, open-last, and fallback segments on a 60s video', () => {
    const mediaDuration = 60;

    // 1) A 从 10s 缺终点（即使绕过解析直接以 10-10 传入），B 为 40-50s -> A 封口到 10-40s（30s），B 为 40-50s（10s），总拼接 40s，无重复计时
    const rawMissingEnd = [seg('a', 0, 10, 10), seg('b', 1, 40, 50)];
    const fullMissing = buildMediaTimelineTracks(rawMissingEnd, mediaDuration).filter(
      (item) => item.kind === 'segment'
    );
    const clipsMissing = buildStitchedClipTimeline(rawMissingEnd, mediaDuration);
    expect(fullMissing.map((item) => [item.startSeconds, item.endSeconds, item.duration])).toEqual([
      [10, 40, 30],
      [40, 50, 10]
    ]);
    expect(clipsMissing.clips.map((c) => [c.startSeconds, c.endSeconds, c.duration])).toEqual([
      [10, 40, 30],
      [40, 50, 10]
    ]);
    expect(clipsMissing.totalDuration).toBe(40);

    // 2) 解析层规整重叠（10-45 + 40-50）与倒置（10-5 + 40-50）
    const normalizedOverlap = normalizeMediaSegmentRanges([
      { id: 'a', chunkIndex: 0, startSeconds: 10, endSeconds: 45 },
      { id: 'b', chunkIndex: 1, startSeconds: 40, endSeconds: 50 }
    ]);
    expect(normalizedOverlap.map((s) => [s.startSeconds, s.endSeconds])).toEqual([
      [10, 40],
      [40, 50]
    ]);

    // 3) 末段开放区间（40-40）在 full、slice、clips 三模式统一延伸至片尾 60s（20s）
    const openLast = [seg('a', 0, 0, 40), seg('b', 1, 40, 40)];
    const fullOpenLast = buildMediaTimelineTracks(openLast, mediaDuration).filter(
      (item) => item.kind === 'segment'
    );
    const clipsOpenLast = buildStitchedClipTimeline(openLast, mediaDuration);
    const sliceOpenLast = resolveMediaSegmentBounds({
      startSeconds: 40,
      endSeconds: 40,
      mediaDuration
    });
    expect(fullOpenLast[1]).toMatchObject({ startSeconds: 40, endSeconds: 60, duration: 20 });
    expect(clipsOpenLast.clips[1]).toMatchObject({
      startSeconds: 40,
      endSeconds: 60,
      duration: 20
    });
    expect(clipsOpenLast.totalDuration).toBe(60);
    expect(sliceOpenLast).toMatchObject({
      startSeconds: 40,
      endSeconds: 60,
      duration: 20,
      isOpenEnded: true
    });

    // 4) 纯文本降级单段（0-0）在 full、slice、clips 三模式统一占满 0-60s
    const fallbackSeg = [seg('raw', 0, 0, 0)];
    const fullFallback = buildMediaTimelineTracks(fallbackSeg, mediaDuration).filter(
      (item) => item.kind === 'segment'
    );
    const clipsFallback = buildStitchedClipTimeline(fallbackSeg, mediaDuration);
    const sliceFallback = resolveMediaSegmentBounds({
      startSeconds: 0,
      endSeconds: 0,
      mediaDuration
    });
    expect(fullFallback).toHaveLength(1);
    expect(fullFallback[0]).toMatchObject({ startSeconds: 0, endSeconds: 60, duration: 60 });
    expect(clipsFallback.totalDuration).toBe(60);
    expect(sliceFallback).toMatchObject({
      startSeconds: 0,
      endSeconds: 60,
      duration: 60,
      isOpenEnded: true
    });
  });

  it('unifies same-start identical, longer-first, shorter-first, and nested segments without replay or double-counting on a 60s video', () => {
    const mediaDuration = 60;

    // 1) 同区间（A: 10-30, B: 10-30）：保留两条引用 ID/定位，播放并集仅计一次（20s）
    const sameRangeRaw = [seg('a', 0, 10, 30), seg('b', 1, 10, 30)];
    const sameRangeNorm = normalizeMediaSegmentRanges(sameRangeRaw);
    expect(sameRangeNorm.map((s) => [s.id, s.startSeconds, s.endSeconds])).toEqual([
      ['a', 10, 30],
      ['b', 10, 30]
    ]);
    const sameRangeFull = buildMediaTimelineTracks(sameRangeRaw, mediaDuration);
    const sameRangeFullSegs = sameRangeFull.filter((item) => item.kind === 'segment');
    expect(sameRangeFullSegs[0]).toMatchObject({
      key: 'a',
      startSeconds: 10,
      endSeconds: 30,
      duration: 20
    });
    expect(sameRangeFullSegs[1]).toMatchObject({
      key: 'b',
      startSeconds: 10,
      endSeconds: 30,
      duration: 0,
      covered: true
    });
    expect(sameRangeFull.reduce((acc, item) => acc + item.duration, 0)).toBe(60);
    const sameRangeClips = buildStitchedClipTimeline(sameRangeRaw, mediaDuration);
    expect(sameRangeClips.totalDuration).toBe(20);
    expect(sameRangeClips.clips[0]).toMatchObject({
      startSeconds: 10,
      endSeconds: 30,
      duration: 20,
      virtualStart: 0,
      virtualEnd: 20,
      coveredByPrevious: false
    });
    expect(sameRangeClips.clips[1]).toMatchObject({
      startSeconds: 10,
      endSeconds: 30,
      duration: 0,
      virtualStart: 0,
      virtualEnd: 20,
      coveredByPrevious: true
    });
    expect(mapVirtualTimeToClip(sameRangeClips, 15)).toMatchObject({
      clip: { segment: { id: 'a' } },
      mediaTime: 25
    });
    expect(
      mapMediaTimeToVirtualTime({ timeline: sameRangeClips, activeClipId: 'b', mediaTime: 25 })
    ).toBe(15);

    // 2) 长段在前（A: 10-40, B: 10-30）：B 不被压扁为 40-40，拼接总时长严格为 30s 且不会回跳至 10s
    const longerFirstRaw = [seg('a', 0, 10, 40), seg('b', 1, 10, 30)];
    const longerFirstNorm = normalizeMediaSegmentRanges(longerFirstRaw);
    expect(longerFirstNorm.map((s) => [s.id, s.startSeconds, s.endSeconds])).toEqual([
      ['a', 10, 40],
      ['b', 10, 30]
    ]);
    const longerFirstFull = buildMediaTimelineTracks(longerFirstRaw, mediaDuration);
    const longerFirstFullSegs = longerFirstFull.filter((item) => item.kind === 'segment');
    expect(longerFirstFullSegs[0]).toMatchObject({
      key: 'a',
      startSeconds: 10,
      endSeconds: 40,
      duration: 30
    });
    expect(longerFirstFullSegs[1]).toMatchObject({
      key: 'b',
      startSeconds: 10,
      endSeconds: 30,
      duration: 0,
      covered: true
    });
    expect(longerFirstFull.reduce((acc, item) => acc + item.duration, 0)).toBe(60);
    const longerFirstClips = buildStitchedClipTimeline(longerFirstRaw, mediaDuration);
    expect(longerFirstClips.totalDuration).toBe(30);
    expect(longerFirstClips.clips[0]).toMatchObject({
      startSeconds: 10,
      endSeconds: 40,
      duration: 30,
      coveredByPrevious: false
    });
    expect(longerFirstClips.clips[1]).toMatchObject({
      startSeconds: 10,
      endSeconds: 30,
      duration: 0,
      virtualStart: 0,
      virtualEnd: 20,
      coveredByPrevious: true
    });
    expect(mapVirtualTimeToClip(longerFirstClips, 29)).toMatchObject({
      clip: { segment: { id: 'a' } },
      mediaTime: 39
    });
    expect(
      mapMediaTimeToVirtualTime({ timeline: longerFirstClips, activeClipId: 'b', mediaTime: 25 })
    ).toBe(15);

    // 3) 短段在前（A: 10-30, B: 10-40）：A 覆盖 10-30（20s），B 续播 30-40（10s），总时长 30s 无回跳
    const shorterFirstRaw = [seg('a', 0, 10, 30), seg('b', 1, 10, 40)];
    const shorterFirstNorm = normalizeMediaSegmentRanges(shorterFirstRaw);
    expect(shorterFirstNorm.map((s) => [s.id, s.startSeconds, s.endSeconds])).toEqual([
      ['a', 10, 30],
      ['b', 30, 40]
    ]);
    const shorterFirstFull = buildMediaTimelineTracks(shorterFirstRaw, mediaDuration);
    const shorterFirstFullSegs = shorterFirstFull.filter((item) => item.kind === 'segment');
    expect(
      shorterFirstFullSegs.map((item) => [
        item.key,
        item.startSeconds,
        item.endSeconds,
        item.duration
      ])
    ).toEqual([
      ['a', 10, 30, 20],
      ['b', 30, 40, 10]
    ]);
    expect(shorterFirstFull.reduce((acc, item) => acc + item.duration, 0)).toBe(60);
    const shorterFirstClips = buildStitchedClipTimeline(shorterFirstRaw, mediaDuration);
    expect(shorterFirstClips.totalDuration).toBe(30);
    expect(
      shorterFirstClips.clips.map((c) => [c.segment.id, c.startSeconds, c.endSeconds, c.duration])
    ).toEqual([
      ['a', 10, 30, 20],
      ['b', 30, 40, 10]
    ]);
    expect(mapVirtualTimeToClip(shorterFirstClips, 25)).toMatchObject({
      clip: { segment: { id: 'b' } },
      mediaTime: 35
    });

    // 4) 异起点真包含（A: 10-40, B: 15-30, C: 50-60）：A 保持 10-40 不丢 30-40，B 保留 15-30 定位，拼接总长 40s
    const nestedRaw = [seg('a', 0, 10, 40), seg('b', 1, 15, 30), seg('c', 2, 50, 60)];
    const nestedNorm = normalizeMediaSegmentRanges(nestedRaw);
    expect(nestedNorm.map((s) => [s.id, s.startSeconds, s.endSeconds])).toEqual([
      ['a', 10, 40],
      ['b', 15, 30],
      ['c', 50, 60]
    ]);
    const nestedClips = buildStitchedClipTimeline(nestedRaw, mediaDuration);
    expect(nestedClips.totalDuration).toBe(40);
    expect(nestedClips.clips[1]).toMatchObject({
      segment: { id: 'b' },
      startSeconds: 15,
      endSeconds: 30,
      duration: 0,
      virtualStart: 5,
      virtualEnd: 20,
      coveredByPrevious: true
    });
    expect(mapVirtualTimeToClip(nestedClips, 35)).toMatchObject({
      clip: { segment: { id: 'c' } },
      mediaTime: 55
    });

    // 5) 三段嵌套且中间段缺终点/倒置终点（A: 10-40, B: 20-(missing/15/30), C: 30-35）：
    // 先求解每段有效终点，B 均封口为 20-30 且不截断 A 的 35-40，保留三段 ID/正文/定位且合并时长均为 30s。
    for (const middleEnd of [undefined, 15, 30]) {
      const raw = [
        seg('a', 0, 10, 40),
        {
          id: 'b',
          chunkIndex: 1,
          startSeconds: 20,
          endSeconds: middleEnd ?? 0,
          title: '段 b'
        },
        seg('c', 2, 30, 35)
      ];
      const norm = normalizeMediaSegmentRanges([
        { id: 'a', startSeconds: 10, endSeconds: 40 },
        {
          id: 'b',
          startSeconds: 20,
          ...(middleEnd !== undefined ? { endSeconds: middleEnd } : {})
        },
        { id: 'c', startSeconds: 30, endSeconds: 35 }
      ]);
      expect(norm.map((s) => [s.id, s.startSeconds, s.endSeconds])).toEqual([
        ['a', 10, 40],
        ['b', 20, 30],
        ['c', 30, 35]
      ]);

      const clips = buildStitchedClipTimeline(raw, mediaDuration);
      expect(clips.totalDuration).toBe(30);
      expect(
        clips.clips.map((c) => [
          c.segment.id,
          c.startSeconds,
          c.endSeconds,
          c.duration,
          Boolean(c.coveredByPrevious)
        ])
      ).toEqual([
        ['a', 10, 40, 30, false],
        ['b', 20, 30, 0, true],
        ['c', 30, 35, 0, true]
      ]);

      const fullTracks = buildMediaTimelineTracks(raw, mediaDuration);
      expect(fullTracks.reduce((sum, entry) => sum + entry.duration, 0)).toBe(60);
      expect(
        fullTracks
          .filter((entry) => entry.kind === 'segment')
          .map((entry) => [
            entry.segment.id,
            entry.startSeconds,
            entry.endSeconds,
            entry.duration,
            Boolean(entry.covered)
          ])
      ).toEqual([
        ['a', 10, 40, 30, false],
        ['b', 20, 30, 0, true],
        ['c', 30, 35, 0, true]
      ]);
    }

    // 6) 中间段缺终点但后续 C 超过外层 A 终点（A: 10-40, B: 20-missing, C: 30-50）：
    // B 封口为 20-30（不截 A），C 30-50 覆盖 A 尾部 [30,40]，A 收敛至 10-30，并集仍完整为 [10,50]（40s）。
    const overlapExtendRaw = [seg('a', 0, 10, 40), seg('b', 1, 20, 0), seg('c', 2, 30, 50)];
    const overlapExtendClips = buildStitchedClipTimeline(overlapExtendRaw, mediaDuration);
    expect(overlapExtendClips.totalDuration).toBe(40);
    expect(
      overlapExtendClips.clips.map((c) => [
        c.segment.id,
        c.startSeconds,
        c.endSeconds,
        c.duration,
        Boolean(c.coveredByPrevious)
      ])
    ).toEqual([
      ['a', 10, 30, 20, false],
      ['b', 20, 30, 0, true],
      ['c', 30, 50, 20, false]
    ]);

    // 7) 三个同起点片段含开放尾段（10-open、10-20、10-30 任意排列）：
    // 归一化后不得顺延出新的更晚起点反向封口开放尾段，落库后再播放仍保持总长 50s（[10, 60]）。
    const sameStartOpenPermutations: Array<
      Array<{ id: string; startSeconds: number; endSeconds?: number }>
    > = [
      [
        { id: 'open', startSeconds: 10 },
        { id: 'b', startSeconds: 10, endSeconds: 20 },
        { id: 'c', startSeconds: 10, endSeconds: 30 }
      ],
      [
        { id: 'open', startSeconds: 10 },
        { id: 'c', startSeconds: 10, endSeconds: 30 },
        { id: 'b', startSeconds: 10, endSeconds: 20 }
      ],
      [
        { id: 'b', startSeconds: 10, endSeconds: 20 },
        { id: 'open', startSeconds: 10 },
        { id: 'c', startSeconds: 10, endSeconds: 30 }
      ],
      [
        { id: 'c', startSeconds: 10, endSeconds: 30 },
        { id: 'open', startSeconds: 10 },
        { id: 'b', startSeconds: 10, endSeconds: 20 }
      ],
      [
        { id: 'b', startSeconds: 10, endSeconds: 20 },
        { id: 'c', startSeconds: 10, endSeconds: 30 },
        { id: 'open', startSeconds: 10 }
      ],
      [
        { id: 'c', startSeconds: 10, endSeconds: 30 },
        { id: 'b', startSeconds: 10, endSeconds: 20 },
        { id: 'open', startSeconds: 10 }
      ]
    ];
    for (const perm of sameStartOpenPermutations) {
      const normalized = normalizeMediaSegmentRanges(perm);
      const asSegments = normalized.map((item, idx) =>
        seg(item.id, idx, item.startSeconds, item.endSeconds)
      );
      const clips = buildStitchedClipTimeline(asSegments, mediaDuration);
      expect(clips.totalDuration).toBe(50);
      const fullTracks = buildMediaTimelineTracks(asSegments, mediaDuration);
      expect(fullTracks.reduce((sum, entry) => sum + entry.duration, 0)).toBe(60);
      expect(
        fullTracks
          .filter((entry) => entry.kind === 'segment')
          .reduce((sum, entry) => sum + entry.duration, 0)
      ).toBe(50);
    }
  });

  it('pauses and clamps end boundary at most once without re-seeking on subsequent seeked/timeupdate events', () => {
    // 1) 播放越过终点 40s（40.08s）：首次触发暂停并回写一次 currentTime=40
    const firstHit = resolveEndBoundaryAction({
      currentTime: 40.08,
      endSeconds: 40,
      paused: false,
      lastClampedEnd: null
    });
    expect(firstHit).toEqual({
      shouldPause: true,
      shouldSeekToEnd: true,
      nextLastClampedEnd: 40
    });

    // 2) 暂停后 seeked/timeupdate 再次触发（即使浏览器关键帧舍入落点在 40.06s）均不再重复 seek 或 pause
    for (const settledTime of [40, 40.002, 40.06]) {
      const afterSettled = resolveEndBoundaryAction({
        currentTime: settledTime,
        endSeconds: 40,
        paused: true,
        lastClampedEnd: firstHit.nextLastClampedEnd
      });
      expect(afterSettled).toEqual({
        shouldPause: false,
        shouldSeekToEnd: false,
        nextLastClampedEnd: 40
      });
    }

    // 3) 到达终点但在 50ms 容差内（40.02s）：仅暂停，无需触发原生 seek
    expect(
      resolveEndBoundaryAction({
        currentTime: 40.02,
        endSeconds: 40,
        paused: false,
        lastClampedEnd: null
      })
    ).toEqual({
      shouldPause: true,
      shouldSeekToEnd: false,
      nextLastClampedEnd: 40
    });

    // 4) 重播回到区间内（10s）后重置收口标记，再次越过 40s 时仍可正常暂停收口
    const duringReplay = resolveEndBoundaryAction({
      currentTime: 10,
      endSeconds: 40,
      paused: false,
      lastClampedEnd: 40
    });
    expect(duringReplay).toEqual({
      shouldPause: false,
      shouldSeekToEnd: false,
      nextLastClampedEnd: null
    });
    expect(
      resolveEndBoundaryAction({
        currentTime: 40.09,
        endSeconds: 40,
        paused: false,
        lastClampedEnd: duringReplay.nextLastClampedEnd
      })
    ).toEqual({
      shouldPause: true,
      shouldSeekToEnd: true,
      nextLastClampedEnd: 40
    });
  });

  it('uses a single-tab continuous slider track for dense 600-segment files and roving tabIndex for normal tracks', () => {
    const denseSegments = Array.from({ length: 600 }, (_, i) =>
      seg(`seg-${i}`, i, i * 10, (i + 1) * 10)
    );
    const denseTracks = buildMediaTimelineTracks(denseSegments, 6000);
    const denseHtml = renderToStaticMarkup(
      React.createElement(SegmentTrackBar, {
        mode: 'full',
        isFullscreen: false,
        clips: [],
        segments: denseSegments,
        activeSegmentId: 'seg-0',
        currentTime: 0,
        canPositionTimelineByTime: true,
        timelineTracks: denseTracks,
        onSelectSegment: vi.fn()
      })
    );
    expect(denseHtml).toContain('role="slider"');
    expect(denseHtml).toContain('aria-valuemax="600"');
    expect((denseHtml.match(/tabindex="0"/gi) ?? []).length).toBe(1);
    expect(denseHtml).not.toContain('<button');

    const normalSegments = [seg('s1', 0, 0, 20), seg('s2', 1, 20, 40), seg('s3', 2, 40, 60)];
    const normalTracks = buildMediaTimelineTracks(normalSegments, 60);
    const normalHtml = renderToStaticMarkup(
      React.createElement(SegmentTrackBar, {
        mode: 'full',
        isFullscreen: false,
        clips: [],
        segments: normalSegments,
        activeSegmentId: 's2',
        currentTime: 25,
        canPositionTimelineByTime: true,
        timelineTracks: normalTracks,
        onSelectSegment: vi.fn()
      })
    );
    expect((normalHtml.match(/<button/gi) ?? []).length).toBe(3);
    expect((normalHtml.match(/tabindex="0"/gi) ?? []).length).toBe(1);
    expect((normalHtml.match(/tabindex="-1"/gi) ?? []).length).toBe(2);
  });
});

describe('global media audio state sync', () => {
  beforeEach(() => resetGlobalMediaAudioState());

  it('broadcasts volume/mute updates across players, auto-mutes at zero, and restores previous volume on unmute', () => {
    const receivedA: Array<{ volume: number; isMuted: boolean }> = [];
    const receivedB: Array<{ volume: number; isMuted: boolean }> = [];
    const unsubA = subscribeGlobalMediaAudioState((s) =>
      receivedA.push({ volume: s.volume, isMuted: s.isMuted })
    );
    const unsubB = subscribeGlobalMediaAudioState((s) =>
      receivedB.push({ volume: s.volume, isMuted: s.isMuted })
    );

    setGlobalMediaVolume(0.36);
    toggleGlobalMediaMute();
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0.36,
      isMuted: true,
      lastNonZeroVolume: 0.36
    });

    // Dragging volume while muted cancels mute; dragging to 0 auto-mutes while preserving lastNonZeroVolume
    setGlobalMediaVolume(0.42);
    setGlobalMediaVolume(0);
    expect(getGlobalMediaAudioState()).toMatchObject({
      volume: 0,
      isMuted: true,
      lastNonZeroVolume: 0.42
    });

    toggleGlobalMediaMute();
    expect(getGlobalMediaAudioState()).toMatchObject({ volume: 0.42, isMuted: false });
    expect(receivedA).toEqual(receivedB);

    unsubA();
    unsubB();
  });
});

describe('unplayable track guard & fallback actions', () => {
  it('flags decoded 0x0 video frames without false-triggering before HAVE_CURRENT_DATA or on audio', () => {
    expect(isVideoTrackUnplayable('video', { readyState: 2, videoWidth: 0, videoHeight: 0 })).toBe(
      true
    );
    expect(isVideoTrackUnplayable('video', { readyState: 1, videoWidth: 0, videoHeight: 0 })).toBe(
      false
    );
    expect(
      isVideoTrackUnplayable('video', { readyState: 2, videoWidth: 720, videoHeight: 1280 })
    ).toBe(false);
    expect(isVideoTrackUnplayable('audio', { readyState: 4, videoWidth: 0, videoHeight: 0 })).toBe(
      false
    );
  });

  it('classifies HTMLMediaElement errors so initial MP4 network aborts (code=4) remain retryable while decode errors (code=3) stay unsupported', () => {
    expect(classifyMediaElementError(2)).toBe('network');
    expect(classifyMediaElementError(3)).toBe('unsupported');
    expect(classifyMediaElementError(4)).toBe('sourceFailed');
    expect(classifyMediaElementError(undefined)).toBe('sourceFailed');
  });

  it.each([
    {
      name: 'codec decode failure exposes open-source without retry',
      input: {
        urlError: false,
        urlErrorKind: null,
        decodeErrorKind: 'unsupported' as const,
        src: '/api/system/file/d/a.avi'
      },
      expected: { isTerminalSourceError: false, canOpenSourceFile: true, canRetryLoad: false }
    },
    {
      name: 'initial source load abort (code=4) allows both retry and open-source',
      input: {
        urlError: false,
        urlErrorKind: null,
        decodeErrorKind: 'sourceFailed' as const,
        src: '/api/system/file/d/a.mp4'
      },
      expected: { isTerminalSourceError: false, canOpenSourceFile: true, canRetryLoad: true }
    },
    {
      name: 'network decode failure allows both open-source and retry',
      input: {
        urlError: false,
        urlErrorKind: null,
        decodeErrorKind: 'network' as const,
        src: '/api/system/file/d/a.mp4'
      },
      expected: { isTerminalSourceError: false, canOpenSourceFile: true, canRetryLoad: true }
    },
    {
      name: 'transient URL load failure allows retry only',
      input: {
        urlError: true,
        urlErrorKind: 'loadFailed' as const,
        decodeErrorKind: 'unsupported' as const,
        src: ''
      },
      expected: { isTerminalSourceError: false, canOpenSourceFile: false, canRetryLoad: true }
    },
    {
      name: 'terminal notFound hides both open-source and retry',
      input: {
        urlError: true,
        urlErrorKind: 'notFound' as const,
        decodeErrorKind: 'unsupported' as const,
        src: ''
      },
      expected: { isTerminalSourceError: true, canOpenSourceFile: false, canRetryLoad: false }
    }
  ])('$name', ({ input, expected }) => {
    expect(resolveMediaFallbackActions(input)).toEqual(expected);
  });

  it('renders retry as a keyboard-accessible button and open-source as an external link', () => {
    const html = renderToStaticMarkup(
      React.createElement(MediaPlaybackFallbackBar, {
        mediaType: 'video',
        fallbackMessage: '加载失败',
        canOpenSourceFile: true,
        canRetryLoad: true,
        src: '/api/system/file/d/sample.mp4',
        openSourceLabel: '打开原文件',
        retryLabel: '重试',
        onRetryLoad: () => {}
      })
    );
    expect(html).toContain('<a ');
    expect(html).toContain('href="/api/system/file/d/sample.mp4"');
    expect(html).toContain('<button type="button"');
    expect(html).toContain('重试</button>');
  });
});

describe('resolveVideoStageLayout & VideoPlayerView portrait presentation', () => {
  const ratio = 720 / 1280;

  it.each([
    {
      name: 'portrait clips card converges container width',
      input: {
        isFullscreen: false,
        adaptiveAspectRatio: true,
        videoNaturalRatio: ratio,
        compact: false,
        mode: 'clips' as const
      },
      expected: {
        isPortraitOrSquare: true,
        containerMaxW: `max(260px, calc((440px) * ${ratio}))`,
        containerMarginX: undefined,
        stageMaxH: '440px',
        stageAspectRatio: ratio
      }
    },
    {
      name: 'portrait full view respects custom maxPortraitHeight and centers horizontally',
      input: {
        isFullscreen: false,
        adaptiveAspectRatio: true,
        videoNaturalRatio: ratio,
        compact: false,
        mode: 'full' as const,
        maxPortraitHeight: 'calc(100vh - 270px)'
      },
      expected: {
        isPortraitOrSquare: true,
        containerMaxW: `max(260px, calc((100vh - 270px) * ${ratio}))`,
        containerMarginX: 'auto',
        stageMaxH: 'calc(100vh - 270px)',
        stageAspectRatio: ratio
      }
    },
    {
      name: 'landscape clips stay full width',
      input: {
        isFullscreen: false,
        adaptiveAspectRatio: true,
        videoNaturalRatio: 16 / 9,
        compact: false,
        mode: 'clips' as const
      },
      expected: {
        isPortraitOrSquare: false,
        containerMaxW: '100%',
        containerMarginX: undefined,
        stageMaxH: '280px',
        stageAspectRatio: 16 / 9
      }
    },
    {
      name: 'fullscreen clears portrait width cap',
      input: {
        isFullscreen: true,
        adaptiveAspectRatio: true,
        videoNaturalRatio: ratio,
        compact: false,
        mode: 'full' as const
      },
      expected: {
        isPortraitOrSquare: false,
        containerMaxW: '100%',
        containerMarginX: undefined,
        stageMaxH: 'none',
        stageAspectRatio: undefined
      }
    }
  ])('$name', ({ input, expected }) => {
    expect(resolveVideoStageLayout(input)).toEqual(expected);
  });

  it('renders current segment banner above <video> inline and inside fullscreen overlay', () => {
    const noop = () => {};
    const baseProps = {
      containerRef: React.createRef<HTMLDivElement>(),
      mediaRef: React.createRef<HTMLVideoElement>(),
      mode: 'full' as const,
      compact: false,
      showVideoHeaderBar: false,
      hasBottomSegmentBar: false,
      adaptiveAspectRatio: true,
      videoNaturalRatio: ratio,
      sourceName: 'portrait.mp4',
      shouldLoadMedia: true,
      src: '/api/system/file/d/portrait.mp4',
      retryNonce: 0,
      sharedMediaEvents: {},
      currentSegmentBannerText: '当前片段：竖屏首章',
      showVideoOverlays: true,
      isPlaying: false,
      urlLoading: false,
      isBuffering: false,
      isFullscreenPanelOpen: false,
      hasFullscreenSegmentPanel: false,
      timeDisplayText: '00:00 / 00:30',
      playLabel: '播放',
      pauseLabel: '暂停',
      segmentsLabel: '片段',
      enterFullscreenLabel: '全屏',
      exitFullscreenLabel: '退出全屏',
      onMouseEnter: noop,
      onMouseMove: noop,
      onMouseLeave: noop,
      onFocus: noop,
      onBlur: noop,
      onStageClick: noop,
      onTogglePlay: noop,
      onToggleFullscreenPanel: noop,
      onToggleFullscreen: noop,
      controlsSlot: null,
      fullscreenDrawerSlot: null,
      bottomSegmentBar: null
    };

    const inlineHtml = renderToStaticMarkup(
      React.createElement(VideoPlayerView, { ...baseProps, isFullscreen: false })
    );
    expect(inlineHtml.indexOf('当前片段：竖屏首章')).toBeGreaterThan(-1);
    expect(inlineHtml.indexOf('<video')).toBeGreaterThan(inlineHtml.indexOf('当前片段：竖屏首章'));

    const fsHtml = renderToStaticMarkup(
      React.createElement(VideoPlayerView, { ...baseProps, isFullscreen: true })
    );
    expect(fsHtml.indexOf('<video')).toBeGreaterThan(-1);
    expect(fsHtml.indexOf('当前片段：竖屏首章')).toBeGreaterThan(fsHtml.indexOf('<video'));
  });
});
