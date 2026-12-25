import { describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  buildAppChatLogFilter,
  buildAppChatLogSearchFilter,
  getAppChatLogNextCursor
} from '@fastgpt/service/core/app/logs/utils';
import {
  SearchAppChatLogsBodySchema,
  GetAppChatLogsBodySchema,
  ExportChatLogsBodySchema
} from '@fastgpt/global/openapi/core/app/log/api';
import { insertChatDocs } from '@test/utils/chatFixture';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

describe('buildAppChatLogFilter', () => {
  const params = {
    appId: '68ad85a7463006c963799a05',
    dateStart: new Date('2026-11-01'),
    dateEnd: new Date('2026-11-10')
  };

  it.each([undefined, '', '  \t'])('omits keyword conditions for %j', (chatSearch) => {
    expect(buildAppChatLogFilter({ ...params, chatSearch })).toEqual(buildAppChatLogFilter(params));
  });

  it('adds keyword conditions when a search term is present', () => {
    expect(buildAppChatLogFilter({ ...params, chatSearch: 'hello' })).toMatchObject({
      chatSearch: 'hello'
    });
  });

  it('uses exact case-sensitive ID matching or title-only matching when selected', () => {
    expect(buildAppChatLogFilter({ ...params, chatSearch: 'Ab.C', searchType: 'chatId' })).toEqual(
      expect.objectContaining({
        chatSearch: 'Ab.C',
        searchType: 'chatId'
      })
    );
    expect(buildAppChatLogFilter({ ...params, chatSearch: '  ', searchType: 'chatId' })).toEqual(
      expect.objectContaining({
        chatSearch: '  ',
        searchType: 'chatId'
      })
    );
    expect(buildAppChatLogFilter({ ...params, chatSearch: 'Ab.C', searchType: 'title' })).toEqual(
      expect.objectContaining({
        chatSearch: 'Ab.C',
        searchType: 'title'
      })
    );
  });

  it('matches only the selected field in MongoDB', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    await insertChatDocs([
      {
        appId,
        teamId,
        tmbId,
        chatId: 'Ab.C',
        title: 'other',
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        updateTime: new Date('2026-11-05')
      },
      {
        appId,
        teamId,
        tmbId,
        chatId: 'ab.c',
        title: 'Ab.C',
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        updateTime: new Date('2026-11-05')
      },
      {
        appId,
        teamId,
        tmbId,
        chatId: 'Ab.C-extra',
        customTitle: 'ab.c',
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        updateTime: new Date('2026-11-05')
      }
    ]);
    const chatRepo = injectRepo(ChatRepoToken);
    const filter = { ...params, appId: String(appId), chatSearch: 'Ab.C' };
    const ids = async (searchType: 'chatId' | 'title') =>
      (await chatRepo.listAppLogsPage({ filter: buildAppChatLogFilter({ ...filter, searchType }) }))
        .map((item) => item.chatId)
        .sort();
    expect(await ids('chatId')).toEqual(['Ab.C']);
    expect(await ids('title')).toEqual(['Ab.C-extra', 'ab.c']);
  });

  it('accepts the mode in search and export but preserves the list contract', () => {
    const input = { ...params, chatSearch: 'Ab.C', searchType: 'chatId' };
    expect(SearchAppChatLogsBodySchema.parse(input).searchType).toBe('chatId');
    expect(
      ExportChatLogsBodySchema.parse({ ...input, title: '', sourcesMap: {}, logKeys: [] })
        .searchType
    ).toBe('chatId');
    expect(GetAppChatLogsBodySchema.parse(input)).not.toHaveProperty('searchType');
    expect(SearchAppChatLogsBodySchema.safeParse({ ...input, searchType: 'invalid' }).success).toBe(
      false
    );
  });
});

describe('buildAppChatLogSearchFilter', () => {
  const baseFilter = {
    appId: '68ad85a7463006c963799a05',
    dateStart: new Date('2026-11-01T00:00:00Z'),
    dateEnd: new Date('2026-11-10T23:59:59Z')
  };

  it('keeps the structured cursor in the request contract', () => {
    const cursor = {
      timestamp: 1735689600000,
      id: '68ad85a7463006c963799a05'
    };

    expect(
      SearchAppChatLogsBodySchema.parse({
        appId: '68ad85a7463006c963799a05',
        dateStart: '2026-11-01T00:00:00.000Z',
        dateEnd: '2026-11-10T23:59:59.999Z',
        cursor
      }).cursor
    ).toEqual(cursor);
  });

  it('keeps the original filter on the first page', () => {
    expect(buildAppChatLogSearchFilter({ where: baseFilter })).toBe(baseFilter);
  });

  it('uses updateTime and _id to continue after the cursor row', () => {
    const id = '68ad85a7463006c963799a05';
    const updateTime = new Date('2026-11-10T03:00:00.000Z');

    expect(
      buildAppChatLogSearchFilter({
        where: baseFilter,
        cursor: { timestamp: updateTime.getTime(), id }
      })
    ).toEqual({
      ...baseFilter,
      cursor: {
        timestamp: updateTime.getTime(),
        id
      }
    });
  });

  it('preserves the date range and continues through tied timestamps with 51-row lookahead', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const start = new Date('2026-11-01T00:00:00Z');
    const end = new Date('2026-11-01T00:00:10Z');
    const chats = Array.from({ length: 120 }, (_, index) => ({
      _id: createEntityId(),
      appId,
      teamId,
      tmbId,
      chatId: `cursor-${index}`,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.api,
      updateTime: new Date(start.getTime() + Math.floor(index / 10) * 1000)
    }));
    await insertChatDocs(chats);
    const chatRepo = injectRepo(ChatRepoToken);
    const where = buildAppChatLogFilter({ appId: String(appId), dateStart: start, dateEnd: end });
    const sort = { updateTime: -1 as const, _id: -1 as const };
    const all = await chatRepo.listAppLogsPage({ filter: where, sort, limit: 200 });
    expect(all).toHaveLength(110);

    const after = async (cursor: { timestamp: number; id: string }) =>
      chatRepo.listAppLogsPage({
        filter: buildAppChatLogSearchFilter({ where, cursor }),
        sort,
        limit: 51
      });
    const cursor = { timestamp: all[49].updateTime.getTime(), id: String(all[49]._id) };
    const next = await after(cursor);
    expect(next.map((item) => String(item._id))).toEqual(
      all.slice(50, 101).map((item) => String(item._id))
    );
    const last = next[49];
    const tail = await after({ timestamp: last.updateTime.getTime(), id: String(last._id) });
    expect(tail.map((item) => String(item._id))).toEqual(
      all.slice(100).map((item) => String(item._id))
    );

    const outsideId = createEntityId();
    expect(await after({ timestamp: start.getTime() - 1, id: outsideId })).toHaveLength(0);
    const beforeRange = await after({ timestamp: end.getTime() + 1000, id: outsideId });
    expect(beforeRange.map((item) => String(item._id))).toEqual(
      all.slice(0, 51).map((item) => String(item._id))
    );
  });
});

describe('getAppChatLogNextCursor', () => {
  it('uses the last returned row instead of the prefetched extra row', () => {
    const returned = Array.from({ length: 50 }, (_, index) => ({
      _id: createEntityId(),
      updateTime: new Date(1_800_000_000_000 - index * 1000)
    }));

    expect(
      getAppChatLogNextCursor({
        list: returned,
        hasMore: true
      })
    ).toEqual({
      timestamp: returned[49].updateTime.getTime(),
      id: returned[49]._id
    });
  });

  it('omits the cursor on the last page', () => {
    expect(
      getAppChatLogNextCursor({
        list: [{ _id: '68ad85a7463006c963799a05', updateTime: new Date() }],
        hasMore: false
      })
    ).toBeUndefined();
  });
});
