import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AxiosError } from 'axios';
import { AIProxyClient } from '../../thirdProvider/aiproxy/client';
import {
  AIPROXY_BATCH_STATUS_CONCURRENCY,
  MAX_AIPROXY_LIST_ALL_PAGES
} from '../../thirdProvider/aiproxy/type';
import {
  isAiproxyNotFoundError,
  tolerateNotFound,
  normalizeRelayNoChannelError
} from '../../thirdProvider/aiproxy/error';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';

const mockAxiosWithoutSSRF = vi.fn();

vi.mock('../../common/api/axios', () => ({
  axiosWithoutSSRF: (...args: any[]) => mockAxiosWithoutSSRF(...args)
}));

describe('AIProxyClient', () => {
  const config = {
    baseUrl: 'https://aiproxy.example.com',
    token: 'test-admin-token'
  };

  let client: AIProxyClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAxiosWithoutSSRF.mockReset();
    client = new AIProxyClient(() => config);
  });

  it.each([501, 502])('preserves the Axios error for HTTP %d', async (status) => {
    const error = Object.assign(
      new AxiosError('upstream unavailable', AxiosError.ERR_BAD_RESPONSE),
      {
        response: { status, data: { success: false, message: 'upstream error' } }
      }
    );
    mockAxiosWithoutSSRF.mockRejectedValue(error);

    await expect(client.system.channels.getModelCatalog(1)).rejects.toBe(error);
    await expect(client.system.channels.get(1)).rejects.toBe(error);
  });

  it('preserves catalog IDs that can be saved without changing their identity', async () => {
    mockAxiosWithoutSSRF
      .mockResolvedValueOnce({ data: { success: true, data: [{ id: 'vendor/model' }] } })
      .mockResolvedValueOnce({ data: { success: true, data: [{ id: ' vendor/model ' }] } });

    await expect(client.system.channels.getModelCatalog(1)).resolves.toEqual([
      { id: 'vendor/model' }
    ]);
    await expect(client.system.channels.getModelCatalog(1)).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: [0, 'id'] })]
    });
  });

  describe('system.channels', () => {
    it.each([
      {
        search: 'test',
        path: '/api/channels/search?page=2&per_page=20&keyword=test'
      },
      { search: undefined, path: '/api/channels/?page=2&per_page=20' }
    ])('list forwards query params to $path', async ({ search, path }) => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            channels: [{ id: 1, name: 'ch-1', type: 1, models: ['gpt-4'] }],
            total: 1
          }
        }
      });

      const res = await client.system.channels.list({ page: 2, perPage: 20, search });

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'get',
          url: `${config.baseUrl}${path}`,
          headers: { Authorization: 'Bearer test-admin-token' }
        })
      );
      expect(res.channels).toHaveLength(1);
      expect(res.channels[0].id).toBe(1);
      expect(res.total).toBe(1);
    });

    it('get fetches a single channel by id', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: { id: 12, name: 'system-ch' }
        }
      });

      const res = await client.system.channels.get(12);

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'get',
          url: 'https://aiproxy.example.com/api/channel/12'
        })
      );
      expect(res.id).toBe(12);
    });

    it('create posts payload to /api/channel/', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: { success: true, data: { id: 12 } }
      });

      await client.system.channels.create({
        name: 'new-ch',
        type: 1,
        key: 'sk-123',
        models: ['gpt-4']
      });

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          url: 'https://aiproxy.example.com/api/channel/',
          data: expect.objectContaining({ name: 'new-ch', key: 'sk-123' })
        })
      );
    });

    it('batchDelete posts ids to /api/channels/batch_delete', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: { success: true, data: null }
      });

      await client.system.channels.batchDelete([1, 2, 3]);

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          url: 'https://aiproxy.example.com/api/channels/batch_delete',
          data: [1, 2, 3]
        })
      );
    });

    it('throws error when envelope success is false', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: { success: false, message: 'channel name duplicated' }
      });

      await expect(
        client.system.channels.create({
          name: 'dup',
          type: 1,
          key: 'sk',
          models: ['m']
        })
      ).rejects.toThrow('channel name duplicated');
    });

    it('propagates raw 404 http error without wrapping in ModelErrEnum', async () => {
      const err404 = { response: { status: 404, data: { message: 'not found' } } };
      mockAxiosWithoutSSRF.mockRejectedValueOnce(err404);

      await expect(client.system.channels.get(404)).rejects.toBe(err404);
    });

    it('caps listAll pagination at MAX_AIPROXY_LIST_ALL_PAGES even when upstream keeps reporting more rows', async () => {
      let page = 0;
      mockAxiosWithoutSSRF.mockImplementation(async () => {
        page += 1;
        return {
          data: {
            success: true,
            data: {
              channels: Array.from({ length: 100 }, (_, idx) => ({
                id: (page - 1) * 100 + idx + 1,
                name: `ch-${page}-${idx}`,
                type: 1,
                models: []
              })),
              total: 999999
            }
          }
        };
      });

      await expect(client.system.channels.listAll()).rejects.toThrow(
        `AIProxy channel list exceeded maximum page limit (${MAX_AIPROXY_LIST_ALL_PAGES})`
      );
      expect(page).toBe(MAX_AIPROXY_LIST_ALL_PAGES);
    });

    it('bounds batchUpdateStatus concurrency to AIPROXY_BATCH_STATUS_CONCURRENCY', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      mockAxiosWithoutSSRF.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { data: { success: true, data: null } };
      });

      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      const res = await client.system.channels.batchUpdateStatus(ids, 2);

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledTimes(12);
      expect(maxInFlight).toBeLessThanOrEqual(AIPROXY_BATCH_STATUS_CONCURRENCY);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(res).toEqual({ succeededIds: ids, failures: [] });
    });

    it('waits for all queued status writes to settle after an early failure before returning confirmed successes and failures', async () => {
      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      const firstError = new Error('channel 1 update rejected');
      const releasePending = Promise.withResolvers<void>();
      const startedIds: number[] = [];

      mockAxiosWithoutSSRF.mockImplementation(async ({ url }: { url: string }) => {
        const match = /\/channel\/(\d+)\/status$/.exec(url);
        const id = Number(match?.[1]);
        startedIds.push(id);
        if (id === 1) {
          throw firstError;
        }
        await releasePending.promise;
        return { data: { success: true, data: null } };
      });

      let settled = false;
      const batchPromise = client.system.channels.batchUpdateStatus(ids, 2).then((result) => {
        settled = true;
        return result;
      });

      // 首项立刻失败，但其余并发与排队项仍未完成，调用不得提前返回以免后续请求在返回后继续写入。
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      expect(startedIds.length).toBeLessThan(ids.length);

      releasePending.resolve();
      const result = await batchPromise;
      const callsAtReturn = mockAxiosWithoutSSRF.mock.calls.length;

      expect(result).toEqual({
        succeededIds: ids.slice(1),
        failures: [{ id: 1, error: firstError }]
      });
      expect(callsAtReturn).toBe(12);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockAxiosWithoutSSRF).toHaveBeenCalledTimes(callsAtReturn);
    });
  });

  describe('group.channels', () => {
    const groupId = 'fastgpt:tmb:12345';

    it('list queries group-scoped endpoint', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            channels: [{ id: 10, name: 'team-ch', group_id: groupId }],
            total: 1
          }
        }
      });

      const res = await client.group(groupId).channels.list({ page: 1 });

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'get',
          url: `https://aiproxy.example.com/api/group/${encodeURIComponent(groupId)}/channels/?page=1`
        })
      );
      expect(res.channels[0].id).toBe(10);
    });

    it('list returns empty channels and 0 total when group returns 404', async () => {
      mockAxiosWithoutSSRF.mockRejectedValueOnce({
        response: { status: 404 }
      });

      const res = await client.group(groupId).channels.list();
      expect(res).toEqual({ channels: [], total: 0 });
    });

    it('listAll returns empty array when group returns 404', async () => {
      mockAxiosWithoutSSRF.mockRejectedValueOnce({
        response: { status: 404 }
      });

      const res = await client.group(groupId).channels.listAll();
      expect(res).toEqual([]);
    });

    it('create posts to group-scoped endpoint', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: { success: true, data: { id: 12 } }
      });

      await client.group(groupId).channels.create({
        name: 'member-ch',
        type: 1,
        key: 'sk-abc',
        models: ['gpt-4']
      });

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          url: `https://aiproxy.example.com/api/group/${encodeURIComponent(groupId)}/channel/`,
          data: expect.objectContaining({ name: 'member-ch' })
        })
      );
    });

    it('resolves an empty creation response by exact name across pages in the same group', async () => {
      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({ data: { success: true, data: null } })
        .mockResolvedValueOnce({
          data: { success: true, data: { channels: [{ id: 1, name: 'target-extra' }], total: 2 } }
        })
        .mockResolvedValueOnce({
          data: { success: true, data: { channels: [{ id: 22, name: 'target' }], total: 2 } }
        });
      await expect(
        client.group(groupId).channels.create({ name: 'target', type: 1, key: 'sk', models: [] })
      ).resolves.toEqual({ id: 22 });
      expect(mockAxiosWithoutSSRF).toHaveBeenLastCalledWith(
        expect.objectContaining({
          url: `https://aiproxy.example.com/api/group/${encodeURIComponent(groupId)}/channels/search?page=2&per_page=100&keyword=target`
        })
      );
    });

    it.each([
      { channels: [] },
      {
        channels: [
          { id: 1, name: 'target' },
          { id: 2, name: 'target' }
        ]
      }
    ])('does not invent an ID for missing or ambiguous creation results', async ({ channels }) => {
      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({ data: { success: true, data: null } })
        .mockResolvedValueOnce({
          data: { success: true, data: { channels, total: channels.length } }
        });
      await expect(
        client.group(groupId).channels.create({ name: 'target', type: 1, key: 'sk', models: [] })
      ).rejects.toThrow('could not be resolved uniquely');
    });

    it('rejects listAll and create fallback explicitly when a returned channel is missing name instead of throwing a trim TypeError', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            channels: [{ id: 611, type: 1, status: 1, models: ['gpt-4'] }],
            total: 1
          }
        }
      });
      await expect(client.group(groupId).channels.listAll()).rejects.toThrow(
        'Invalid AIProxy channel list response:'
      );

      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({ data: { success: true, data: null } })
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: {
              channels: [{ id: 611, type: 1, status: 1, models: ['gpt-4'] }],
              total: 1
            }
          }
        });
      await expect(
        client.group(groupId).channels.create({ name: 'target', type: 1, key: 'sk', models: [] })
      ).rejects.toThrow('Invalid AIProxy channel list response:');

      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({ data: { success: true, data: null } })
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: {
              channels: [
                {
                  id: 611,
                  name: 'target',
                  type: 1,
                  status: 1,
                  models: null,
                  sets: null,
                  model_mapping: null,
                  configs: null
                }
              ],
              total: 1
            }
          }
        });
      await expect(
        client.group(groupId).channels.create({ name: 'target', type: 1, key: 'sk', models: [] })
      ).resolves.toEqual({ id: 611 });
    });

    it('accepts unknown (0), auto-disabled (3), and future numeric status codes via ChannelStatusReadSchema in listAll', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            channels: [
              { id: 701, name: 'ch-unknown', status: 0, created_at: 1000 },
              { id: 702, name: 'ch-auto-disabled', status: 3, created_at: 1000 },
              { id: 703, name: 'ch-future-status', status: 99, created_at: 1000 }
            ],
            total: 3
          }
        }
      });

      const list = await client.group(groupId).channels.listAll();
      expect(list.map((item) => ({ id: item.id, status: item.status }))).toEqual([
        { id: 701, status: 0 },
        { id: 702, status: 3 },
        { id: 703, status: 0 }
      ]);
    });

    it('rejects page > 1 404 without letting tolerateNotFound swallow it, and rejects duplicate IDs or shrinking/overflowing total across pages', async () => {
      // 1. 续页（page > 1）命中 404 必须抛出明确分页中断错误，且绝不被外层 tolerateNotFound 吞掉
      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 801, name: 'p1', status: 1 }], total: 2 }
          }
        })
        .mockRejectedValueOnce({ response: { status: 404 } });
      await expect(
        tolerateNotFound(() => client.group(groupId).channels.listAll(), [])
      ).rejects.toThrow('AIProxy channel list pagination interrupted at page 2 (1/2)');

      // 2. 跨页重复 channel.id 必须拒收
      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 811, name: 'dup', status: 1 }], total: 2 }
          }
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 811, name: 'dup', status: 1 }], total: 2 }
          }
        });
      await expect(client.group(groupId).channels.listAll()).rejects.toThrow(
        'Invalid AIProxy channel list response: duplicate channel id 811 across pages'
      );

      // 3. 续页 total 缩水必须拒收
      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 821, name: 'a', status: 1 }], total: 3 }
          }
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 822, name: 'b', status: 1 }], total: 2 }
          }
        });
      await expect(client.group(groupId).channels.listAll()).rejects.toThrow(
        'Invalid AIProxy channel list response: inconsistent total count across pages (2 < 3)'
      );

      // 4. 累计返回条数超出当页 total 必须拒收
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            channels: [
              { id: 831, name: 'a', status: 1 },
              { id: 832, name: 'b', status: 1 }
            ],
            total: 1
          }
        }
      });
      await expect(client.group(groupId).channels.listAll()).rejects.toThrow(
        'Invalid AIProxy channel list response: inconsistent total count across pages (2 > 1)'
      );

      // 5. 首页或续页 HTTP 500 含 "record not found" 绝不可误判为空分组（与单渠道详情接口的 500 兼容隔离）
      const err500RecordNotFound = Object.assign(new AxiosError('Request failed with status 500'), {
        response: { status: 500, data: { message: 'group_channel record not found' } }
      });
      mockAxiosWithoutSSRF.mockRejectedValueOnce(err500RecordNotFound);
      await expect(client.group(groupId).channels.listAll()).rejects.toBe(err500RecordNotFound);

      mockAxiosWithoutSSRF
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { channels: [{ id: 841, name: 'p1', status: 1 }], total: 2 }
          }
        })
        .mockRejectedValueOnce(err500RecordNotFound);
      await expect(client.group(groupId).channels.listAll()).rejects.toBe(err500RecordNotFound);
    });

    it('batchDelete posts to group batch_delete endpoint', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: { success: true, data: null }
      });

      await client.group(groupId).channels.batchDelete([10, 11]);

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          url: `https://aiproxy.example.com/api/group/${encodeURIComponent(groupId)}/channels/batch_delete`,
          data: [10, 11]
        })
      );
    });
  });

  describe('logs and observability', () => {
    it('group logs search formats query and maps group_channel_id', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            logs: [
              {
                id: 100,
                model_name: 'gpt-4o',
                group_channel_id: 88,
                created_at: 12345
              }
            ],
            total: 1
          }
        }
      });

      const res = await client.group('grp-1').logs.search({
        requestId: 'req-1',
        channelId: 88,
        pageSize: 10
      });

      expect(mockAxiosWithoutSSRF).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'get',
          url: expect.stringContaining('/api/log/grp-1/group_channel/search')
        })
      );
      expect(res.list[0].channel).toBe(88);
      expect(res.total).toBe(1);
    });

    it('system dashboard get maps summary channel_id', async () => {
      mockAxiosWithoutSSRF.mockResolvedValueOnce({
        data: {
          success: true,
          data: [
            {
              timestamp: 1000,
              summary: [{ group_channel_id: 99, total_calls: 10 }]
            }
          ]
        }
      });

      const res = await client.system.dashboard.get({
        timezone: 'UTC',
        timespan: 'day'
      });

      expect(res[0].summary[0].channel_id).toBe(99);
    });
  });
});

describe('AIProxy Error Helpers', () => {
  describe('isAiproxyNotFoundError', () => {
    it('matches 404 status codes', () => {
      expect(isAiproxyNotFoundError({ status: 404 })).toBe(true);
      expect(isAiproxyNotFoundError({ response: { status: 404 } })).toBe(true);
    });

    it('matches 500 status code with record not found message including AxiosError responses', () => {
      expect(
        isAiproxyNotFoundError({
          message: 'Request failed with status code 500',
          response: { status: 500, data: { message: 'group_channel record not found' } }
        })
      ).toBe(true);
      expect(isAiproxyNotFoundError({ status: 500, message: 'Record Not Found' })).toBe(true);
      expect(
        isAiproxyNotFoundError(
          Object.assign(new AxiosError('Request failed with status code 500'), {
            response: { status: 500, data: { message: 'group_channel record not found' } }
          })
        )
      ).toBe(true);
    });

    it('returns false for unrelated errors and domain enums', () => {
      expect(isAiproxyNotFoundError(new Error('connection timeout'))).toBe(false);
      expect(isAiproxyNotFoundError({ response: { status: 500, data: { message: 'boom' } } })).toBe(
        false
      );
      expect(
        isAiproxyNotFoundError({
          message: 'record not found',
          response: { status: 500, data: { message: 'database unavailable' } }
        })
      ).toBe(false);
      expect(
        isAiproxyNotFoundError(
          Object.assign(new AxiosError('Request failed with status code 500'), {
            response: { status: 500, data: { message: 'internal server error' } }
          })
        )
      ).toBe(false);
      expect(isAiproxyNotFoundError(null)).toBe(false);
      expect(isAiproxyNotFoundError(ModelErrEnum.channelNotExist)).toBe(false);
    });
  });

  describe('tolerateNotFound', () => {
    it('returns result when fetch succeeds', async () => {
      const res = await tolerateNotFound(async () => 'success', 'fallback');
      expect(res).toBe('success');
    });

    it('returns fallback when fetch throws a 404 not found error', async () => {
      const res = await tolerateNotFound(async () => {
        throw { response: { status: 404 } };
      }, 'fallback');
      expect(res).toBe('fallback');
    });

    it('rethrows when fetch throws other errors', async () => {
      await expect(
        tolerateNotFound(async () => {
          throw new Error('fatal error');
        }, 'fallback')
      ).rejects.toThrow('fatal error');
    });
  });

  describe('normalizeRelayNoChannelError', () => {
    it('converts relay 404 no available channel errors to ModelErrEnum.noAvailableChannel', () => {
      const err = {
        response: { status: 404, data: { message: 'no available channel for model' } }
      };
      expect(normalizeRelayNoChannelError(err)).toBe(ModelErrEnum.noAvailableChannel);
    });

    it('leaves other 404 errors or non-404 errors unmodified', () => {
      const notFoundOther = { response: { status: 404, data: { message: 'other error' } } };
      expect(normalizeRelayNoChannelError(notFoundOther)).toBe(notFoundOther);

      const serverErr = { response: { status: 500, data: { message: 'no available channel' } } };
      expect(normalizeRelayNoChannelError(serverErr)).toBe(serverErr);
    });
  });
});
