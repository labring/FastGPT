import { describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import {
  buildMediaQuoteMap,
  createMediaCiteTagStreamFilter,
  extractMediaCiteIdsFromText,
  findIncompleteMediaCiteTagTailStart,
  normalizeMediaCiteIds,
  resolveMediaCitationGroups,
  stripMediaCiteTags
} from '@fastgpt/global/core/dataset/mediaCitation';

const makeQuote = (
  id: string,
  collectionId: string,
  collectionType: DatasetCollectionTypeEnum,
  sourceName: string,
  chunkIndex: number,
  metadata?: {
    startSeconds: number;
    endSeconds: number;
    title?: string;
  }
): SearchDataResponseQuoteListItemType => ({
  id,
  collectionId,
  collectionType,
  datasetId: 'ds-1',
  sourceName,
  chunkIndex,
  score: [],
  ...(metadata ? { metadata } : {})
});

describe('mediaCitation unified <video>/<audio> tag helpers', () => {
  const quoteList: SearchDataResponseQuoteListItemType[] = [
    makeQuote(
      '6b1b61d8f5314a12732ea119',
      'col-video-1',
      DatasetCollectionTypeEnum.video,
      '4.17.1 版本介绍.mp4',
      2,
      {
        startSeconds: 85,
        endSeconds: 145,
        title: '管理员入口调整'
      }
    ),
    makeQuote(
      '6b1b61d8f5314a12732ea118',
      'col-video-1',
      DatasetCollectionTypeEnum.video,
      '4.17.1 版本介绍.mp4',
      1,
      {
        startSeconds: 26,
        endSeconds: 85,
        title: '开场介绍与演示说明'
      }
    ),
    makeQuote(
      '6b1bb26af5314a12732f6be4',
      'col-audio-1',
      DatasetCollectionTypeEnum.audio,
      'route.mp3',
      0,
      {
        startSeconds: 0,
        endSeconds: 43,
        title: '路线规划'
      }
    ),
    makeQuote(
      '6b1b61d8f5314a12732ea199',
      'col-doc-1',
      DatasetCollectionTypeEnum.file,
      'release.pdf',
      0
    )
  ];

  it('normalizes, deduplicates, and extracts IDs from <video>/<audio> data-cite-ids tags while ignoring external media tags', () => {
    expect(
      normalizeMediaCiteIds('6b1b61d8f5314a12732ea119, 6B1B61D8F5314A12732EA119, invalid-id')
    ).toEqual(['6b1b61d8f5314a12732ea119']);

    const answer = [
      '部署步骤如下[6b1b61d8f5314a12732ea118](CITE)。',
      '<video data-cite-ids="6b1b61d8f5314a12732ea119,6B1B61D8F5314A12732EA118"></video>',
      "<audio data-cite-ids='6b1bb26af5314a12732f6be4' />",
      '<video src="https://cdn.example.com/6b1b61d8f5314a12732ea199.mp4"></video>'
    ].join('\n');

    expect(extractMediaCiteIdsFromText(answer)).toEqual([
      '6b1b61d8f5314a12732ea119',
      '6b1b61d8f5314a12732ea118',
      '6b1bb26af5314a12732f6be4'
    ]);
  });

  it('strips only data-cite-ids media tags (including invalid IDs & unclosed tails) and preserves normal <video src>', () => {
    const input = [
      '第一段说明',
      '<video data-cite-ids="6b1b61d8f5314a12732ea118,6b1b61d8f5314a12732ea119"></video>',
      '<audio data-cite-ids="not-a-valid-id"></audio>',
      '<video src="https://example.com/demo.mp4"></video>',
      '结尾说明'
    ].join('\n');

    expect(stripMediaCiteTags(input)).toBe(
      '第一段说明\n<video src="https://example.com/demo.mp4"></video>\n结尾说明'
    );
    expect(stripMediaCiteTags('前文\n<video data-cite-ids="6b1b61d8f5314a12732ea118')).toBe(
      '前文\n'
    );
  });

  it('streams cross-chunk tag stripping accurately at 1-char boundaries without touching external <video src>', () => {
    const full =
      '段落一\n<video data-cite-ids="6b1b61d8f5314a12732ea118,6b1b61d8f5314a12732ea119"></video>\n外链：<video src="https://example.com/a.mp4"></video>\n<audio data-cite-ids="6b1bb26af5314a12732f6be4"></audio>\n段落二';
    const filter = createMediaCiteTagStreamFilter();
    let streamed = '';
    for (const ch of full) {
      streamed += filter.feed({ text: ch, retainDatasetCite: false, isStreamEnd: false });
    }
    streamed += filter.feed({ text: '', retainDatasetCite: false, isStreamEnd: true });

    expect(streamed).toBe('段落一\n外链：<video src="https://example.com/a.mp4"></video>\n段落二');
  });

  it('detects incomplete streaming media-cite tag tails for frontend flicker hiding', () => {
    const longIncomplete =
      '演示如下：\n<video data-cite-ids="6b1b61d8f5314a12732ea118,6b1b61d8f5314a12732ea119,6b1bb26af5314a12732f6be4,6b1b61d8f5314a12732ea199';
    expect(findIncompleteMediaCiteTagTailStart(longIncomplete)).toBe('演示如下：\n'.length);
    expect(
      findIncompleteMediaCiteTagTailStart(
        '演示如下：\n<video data-cite-ids="6b1b61d8f5314a12732ea118"></vid'
      )
    ).toBe('演示如下：\n'.length);
    expect(
      findIncompleteMediaCiteTagTailStart(
        '演示如下：\n<video data-cite-ids="6b1b61d8f5314a12732ea118"></video>'
      )
    ).toBe(-1);
  });

  it('merges same-collection segments sorted by startSeconds, splits distinct collections, and ignores non-media or unknown IDs', () => {
    const quoteMap = buildMediaQuoteMap(quoteList);
    expect(quoteMap?.size).toBe(3);

    const groups = resolveMediaCitationGroups(
      [
        '6b1b61d8f5314a12732ea119', // 01:25
        '6b1b61d8f5314a12732ea118', // 00:26 (same video -> merge & sort first)
        '6b1bb26af5314a12732f6be4', // separate audio collection -> second group
        '6b1b61d8f5314a12732ea199', // pdf doc -> ignored
        'ffffffffffffffffffffffff' // unknown -> ignored
      ],
      quoteMap
    );

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      collectionId: 'col-video-1',
      mediaType: 'video',
      sourceName: '4.17.1 版本介绍.mp4'
    });
    expect(groups[0].segments.map((s) => s.id)).toEqual([
      '6b1b61d8f5314a12732ea118',
      '6b1b61d8f5314a12732ea119'
    ]);
    expect(groups[1]).toMatchObject({
      collectionId: 'col-audio-1',
      mediaType: 'audio',
      sourceName: 'route.mp3'
    });
  });
});
