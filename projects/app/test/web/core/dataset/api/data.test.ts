import { expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getCollectionIcon } from '@fastgpt/global/core/dataset/utils';
import { getQuoteData } from '@/web/core/dataset/api/data';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/web/common/api/request', () => ({ POST: mocks.post }));

it.each([
  ['futureType', 'guide.pdf', 'unknown', 'file/fill/file'],
  [
    DatasetCollectionTypeEnum.link,
    'Product Docs',
    DatasetCollectionTypeEnum.link,
    'common/linkBlue'
  ]
])(
  'normalizes quote type %s and preserves its display data',
  async (type, name, expected, icon) => {
    mocks.post.mockResolvedValueOnce({
      q: 'Cited question',
      a: 'Cited answer',
      collection: {
        _id: '68ad85a7463006c963799a06',
        datasetId: '68ad85a7463006c963799a09',
        name,
        type
      }
    });
    const quote = await getQuoteData({ id: '68ad85a7463006c963799a05' });
    expect(quote).toMatchObject({
      q: 'Cited question',
      a: 'Cited answer',
      collection: { type: expected, name }
    });
    expect(getCollectionIcon(quote.collection)).toBe(icon);
  }
);
