import { describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import {
  buildMediaQuoteMap,
  parseMediaCiteBlockIds,
  resolveMediaCitationGroups
} from '@fastgpt/global/core/dataset/mediaCitation';

describe('mediaCitation inline media-cite helpers', () => {
  const quoteList: SearchDataResponseQuoteListItemType[] = [
    {
      id: '6b1b61d8f5314a12732ea119',
      collectionId: 'col-video-1',
      collectionType: DatasetCollectionTypeEnum.video,
      datasetId: 'ds-1',
      sourceName: '4.17.1 版本介绍.mp4',
      chunkIndex: 2,
      score: [],
      metadata: {
        startSeconds: 85,
        endSeconds: 145,
        startTime: '01:25',
        endTime: '02:25',
        title: '管理员入口调整'
      }
    },
    {
      id: '6b1b61d8f5314a12732ea118',
      collectionId: 'col-video-1',
      collectionType: DatasetCollectionTypeEnum.video,
      datasetId: 'ds-1',
      sourceName: '4.17.1 版本介绍.mp4',
      chunkIndex: 1,
      score: [],
      metadata: {
        startSeconds: 26,
        endSeconds: 85,
        startTime: '00:26',
        endTime: '01:25',
        title: '开场介绍与演示说明'
      }
    },
    {
      id: '6b1bb26af5314a12732f6be4',
      collectionId: 'col-audio-1',
      collectionType: DatasetCollectionTypeEnum.audio,
      datasetId: 'ds-1',
      sourceName: 'route.mp3',
      chunkIndex: 0,
      score: [],
      metadata: {
        startSeconds: 0,
        endSeconds: 43,
        startTime: '00:00',
        endTime: '00:43',
        title: '路线规划'
      }
    },
    {
      id: '6b1b61d8f5314a12732ea199',
      collectionId: 'col-doc-1',
      collectionType: DatasetCollectionTypeEnum.file,
      datasetId: 'ds-1',
      sourceName: 'release.pdf',
      chunkIndex: 0,
      score: []
    }
  ];

  it('extracts deduplicated 24-hex IDs from multiline, comma, or bullet formatted blocks', () => {
    const raw = `
      - 6b1b61d8f5314a12732ea119, 6b1b61d8f5314a12732ea118
      6B1B61D8F5314A12732EA119
      not-an-id
    `;
    expect(parseMediaCiteBlockIds(raw)).toEqual([
      '6b1b61d8f5314a12732ea119',
      '6b1b61d8f5314a12732ea118'
    ]);
  });

  it('merges multiple segments of the same collection sorted by startSeconds and ignores non-media or unknown IDs', () => {
    const quoteMap = buildMediaQuoteMap(quoteList);
    expect(quoteMap?.size).toBe(3);

    const groups = resolveMediaCitationGroups(
      [
        '6b1b61d8f5314a12732ea119', // 01:25
        '6b1b61d8f5314a12732ea118', // 00:26 (same video -> should merge & sort first)
        '6b1b61d8f5314a12732ea199', // pdf doc -> ignored
        'ffffffffffffffffffffffff' // hallucinated -> ignored
      ],
      quoteMap
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      collectionId: 'col-video-1',
      mediaType: 'video',
      sourceName: '4.17.1 版本介绍.mp4'
    });
    expect(groups[0].segments.map((s) => s.id)).toEqual([
      '6b1b61d8f5314a12732ea118',
      '6b1b61d8f5314a12732ea119'
    ]);
  });

  it('splits segments from different media collections into separate groups', () => {
    const quoteMap = buildMediaQuoteMap(quoteList);
    const groups = resolveMediaCitationGroups(
      ['6b1b61d8f5314a12732ea119', '6b1bb26af5314a12732f6be4'],
      quoteMap
    );

    expect(groups.map((g) => ({ collectionId: g.collectionId, mediaType: g.mediaType }))).toEqual([
      { collectionId: 'col-video-1', mediaType: 'video' },
      { collectionId: 'col-audio-1', mediaType: 'audio' }
    ]);
  });
});
