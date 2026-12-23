import { DatasetDataIndexStatusEnum } from '@fastgpt/global/core/dataset/data/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { describe, expect, it } from 'vitest';
import {
  assertDatasetDataWritable,
  matchDatasetDataMarkdownImages,
  uniqueDatasetDataMarkdownImageUrls
} from '@fastgpt/service/core/dataset/data/utils';

describe('matchDatasetDataMarkdownImages', () => {
  it('图片索引提取地址时排除标题与尖括号，保留完整 raw 供描述回填', () => {
    const node = '![figure](<https://example.com/a).png> "caption")';
    expect(matchDatasetDataMarkdownImages(`text ${node}`)).toEqual([
      { raw: node, alt: 'figure', url: 'https://example.com/a).png', index: 5 }
    ]);
  });

  it('空地址不进入图片索引', () => {
    expect(matchDatasetDataMarkdownImages('![empty](<> "caption")')).toEqual([]);
  });
});

describe('uniqueDatasetDataMarkdownImageUrls', () => {
  it('同一图片的不同标题与目的地址写法只生成一个索引 URL', () => {
    expect(
      uniqueDatasetDataMarkdownImageUrls([
        '![a](https://example.com/a.png "one")',
        "![b](<https://example.com/a.png> 'two')",
        '![c](https://example.com/b.png (three))',
        null,
        undefined,
        ''
      ])
    ).toEqual(['https://example.com/a.png', 'https://example.com/b.png']);
  });
});

describe('assertDatasetDataWritable', () => {
  it.each([
    DatasetDataIndexStatusEnum.indexing,
    DatasetDataIndexStatusEnum.rebuildIndexPending,
    DatasetDataIndexStatusEnum.rebuildIndexRunning,
    DatasetDataIndexStatusEnum.rebuildSynonymPending,
    DatasetDataIndexStatusEnum.rebuildSynonymRunning,
    UNKNOWN_ENUM_VALUE
  ])('protects in-progress or unknown status %s', async (status) => {
    await expect(assertDatasetDataWritable({ indexStatus: status })).rejects.toBe(
      DatasetErrEnum.dataNotIndexed
    );
  });
  it('keeps unknown status write-protected even when indexError is true', async () => {
    await expect(
      assertDatasetDataWritable({ indexStatus: UNKNOWN_ENUM_VALUE, indexError: true })
    ).rejects.toBe(DatasetErrEnum.dataNotIndexed);
  });
  it.each([
    undefined,
    DatasetDataIndexStatusEnum.indexed,
    DatasetDataIndexStatusEnum.error,
    DatasetDataIndexStatusEnum.rebuildIndexFailed,
    DatasetDataIndexStatusEnum.rebuildSynonymFailed
  ])('allows edits of completed or failed status %s', (status) => {
    expect(assertDatasetDataWritable({ indexStatus: status })).toBeUndefined();
  });
});
