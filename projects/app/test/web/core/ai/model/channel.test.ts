import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  channelListItemToChannelInfo,
  getChannelList,
  getChannelPageList,
  putChannel
} from '@/web/core/ai/model/channel';
import { ChannelStatusEnum } from '@fastgpt/global/core/ai/model/channel';
import { toOffsetParams } from '@/web/common/api/pagination';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import type { ChannelListItem } from '@fastgpt/global/openapi/core/ai/model/channel/api';

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/web/common/api/request', () => ({
  GET: get,
  POST: vi.fn(),
  PUT: put,
  DELETE: vi.fn()
}));

describe('channel list requests', () => {
  beforeEach(() => {
    get.mockReset();
    put.mockReset();
  });

  it('loads every channel for filters even when the API defaults to a single page', async () => {
    const channels: ChannelListItem[] = Array.from(
      { length: PaginationPageSizeLimit + 1 },
      (_, index) => ({
        id: index + 1,
        created_at: index,
        name: `channel-${index}`,
        type: 1,
        status: 1,
        models: [],
        relatedModelCount: 0
      })
    );
    get.mockImplementation(async ({ params: { offset = 0, pageSize = 20 } = {} } = {}) => ({
      list: channels.slice(offset, offset + pageSize),
      total: channels.length
    }));

    const result = await getChannelList({ channelType: 'team', search: 'matching' });

    expect(result).toHaveLength(channels.length);
    expect(result.map(({ id }) => id)).toEqual(channels.map(({ id }) => id).reverse());
    expect(
      get.mock.calls
        .filter(([arg]) => arg?.url === '/core/ai/model/channel/list')
        .map(([arg]) => arg?.params)
    ).toEqual([
      { channelType: 'team', search: 'matching', offset: 0, pageSize: PaginationPageSizeLimit },
      {
        channelType: 'team',
        search: 'matching',
        offset: PaginationPageSizeLimit,
        pageSize: PaginationPageSizeLimit
      }
    ]);
  });

  it('stops when a page becomes empty and leaves explicit page requests paginated', async () => {
    const empty = { list: [], total: 5 };
    get.mockResolvedValue(empty);
    expect(await getChannelList({ channelType: 'system' })).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);

    const params = toOffsetParams({ channelType: 'system' as const, pageNum: 3, pageSize: 2 });
    expect(params).toEqual({ channelType: 'system', offset: 4, pageSize: 2 });
    expect(await getChannelPageList(params)).toEqual(empty);
    expect(get).toHaveBeenLastCalledWith({ url: '/core/ai/model/channel/list', params });
  });

  it('normalizes unknown channel status and configured protocol at HTTP read boundary without fabricating omitted configs', async () => {
    get.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          id: 1,
          name: 'future-status',
          type: 1,
          status: 99,
          models: [],
          relatedModelCount: 0
        },
        {
          id: 2,
          name: 'future-protocol',
          type: 1,
          status: ChannelStatusEnum.ChannelStatusAutoDisabled,
          models: [],
          configs: { chat_upstream_protocol: 'legacy_protocol', vendor_flag: true },
          relatedModelCount: 0
        }
      ]
    });

    const page = await getChannelPageList({ channelType: 'system', offset: 0, pageSize: 20 });
    expect(page.list[0]?.status).toBe(ChannelStatusEnum.ChannelStatusUnknown);
    expect(page.list[0]?.configs).toBeUndefined();
    expect(page.list[1]?.status).toBe(ChannelStatusEnum.ChannelStatusAutoDisabled);
    expect(page.list[1]?.configs).toEqual({
      chat_upstream_protocol: 'auto',
      vendor_flag: true
    });

    expect(
      channelListItemToChannelInfo({
        ...page.list[0]!,
        status: 99 as ChannelStatusEnum
      }).status
    ).toBe(ChannelStatusEnum.ChannelStatusUnknown);
  });

  it('omits undefined key in putChannel while preserving explicit empty string to clear key', async () => {
    put.mockResolvedValue(undefined);

    await putChannel({ id: 12, channelType: 'team', name: 'renamed' });
    expect(put).toHaveBeenLastCalledWith({
      url: '/core/ai/model/channel/update',
      data: {
        id: 12,
        channelType: 'team',
        name: 'renamed'
      }
    });
    expect(put.mock.calls[0]?.[0]?.data).not.toHaveProperty('key');

    await putChannel({ id: 12, channelType: 'team', key: '' });
    expect(put).toHaveBeenLastCalledWith({
      url: '/core/ai/model/channel/update',
      data: {
        id: 12,
        channelType: 'team',
        key: ''
      }
    });
  });
});
