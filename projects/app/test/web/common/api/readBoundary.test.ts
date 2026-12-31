import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationActionEnum,
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

const mocks = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.GET,
  POST: mocks.POST,
  PUT: mocks.PUT,
  DELETE: mocks.DELETE
}));

import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import {
  getAdminModerationPolicy,
  postAdminCheckModeration,
  postAdminGetModerationRecords,
  postAdminUpdateModerationPolicy
} from '@/web/core/plugin/admin/moderation/api';
import { getUserUsages } from '@/web/support/wallet/usage/api';
import { createOpenApiTag, getOpenApiKeys, getOpenApiTags } from '@/web/support/openapi/api';
import { getAppChartData, searchAppChatLogs } from '@/web/core/app/api/log';
import { inferUrlFileType } from '@/web/common/file/api';
import { normalizeChatRecordFileTypes } from '@/web/core/chat/utils';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum
} from '@fastgpt/global/core/chat/constants';

describe('frontend HTTP read boundary helpers', () => {
  beforeEach(() => {
    mocks.GET.mockReset();
    mocks.POST.mockReset();
    mocks.PUT.mockReset();
    mocks.DELETE.mockReset();
  });

  it('normalizes valid list/array responses including empty arrays and rejects corrupted envelopes', () => {
    expect(
      normalizeListResponse({ total: 2, list: [{ v: 1 }, { v: 2 }] }, (item) => ({ v: item.v * 2 }))
    ).toEqual({
      total: 2,
      list: [{ v: 2 }, { v: 4 }]
    });
    expect(normalizeListResponse({ total: 0, list: [] }, (item) => item)).toEqual({
      total: 0,
      list: []
    });
    expect(normalizeArrayResponse([1, 2], (v) => v + 1)).toEqual([2, 3]);
    expect(normalizeArrayResponse([], (v) => v)).toEqual([]);

    const malformedList: { total: number; list: { v: number }[] } = JSON.parse(
      '{"total":0,"list":"invalid"}'
    );
    const nullItemList: { total: number; list: { v: number }[] } = JSON.parse(
      '{"total":1,"list":[null]}'
    );
    const nullList: { total: number; list: { v: number }[] } = JSON.parse('null');
    const nullArray: number[] = JSON.parse('null');
    const objectArray: number[] = JSON.parse('{}');
    expect(() => normalizeListResponse(malformedList, (item) => item)).toThrow(
      i18nT('common:core.chat.error.data_error')
    );
    expect(() => normalizeListResponse(nullItemList, (item) => item)).toThrow(
      i18nT('common:core.chat.error.data_error')
    );
    expect(() => normalizeListResponse(nullList, (item) => item)).toThrow(TypeError);
    expect(() => normalizeArrayResponse(nullArray, (v) => v)).toThrow(
      i18nT('common:core.chat.error.data_error')
    );
    expect(() => normalizeArrayResponse(objectArray, (v) => v)).toThrow(TypeError);
    let capturedError: unknown;
    try {
      assertResponseObject(JSON.parse('null'), 'status');
    } catch (error) {
      capturedError = error;
    }
    expect(capturedError).toBeInstanceOf(TypeError);
    if (capturedError instanceof TypeError) {
      expect(capturedError.message).toBe(i18nT('common:core.chat.error.data_error'));
      expect(capturedError.cause).toBe('Invalid status response payload');
    }
    expect(() => assertResponseObject(JSON.parse('[]'), 'status')).toThrow(TypeError);
  });

  it('normalizes unknown moderation policy actions, records, and check verdicts on client reads', async () => {
    mocks.GET.mockResolvedValueOnce({
      enabled: true,
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        streamInterval: 60,
        suspectedRiskAction: 'future_review_action',
        serviceExceptionAction: 'future_retry_action'
      }
    });

    const policy = await getAdminModerationPolicy();
    expect(policy.strategy.suspectedRiskAction).toBe(UNKNOWN_ENUM_VALUE);
    expect(policy.strategy.serviceExceptionAction).toBe(UNKNOWN_ENUM_VALUE);
    expect(policy.strategy.streamInterval).toBe(60);

    mocks.POST.mockResolvedValueOnce({
      enabled: true,
      hooks: { userInput: true, modelInput: true, finalOutput: true },
      strategy: {
        streamInterval: 80,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
        serviceExceptionAction: 'future_exception_action'
      }
    });

    const updated = await postAdminUpdateModerationPolicy({
      enabled: true,
      hooks: { userInput: true, modelInput: true, finalOutput: true },
      strategy: {
        streamInterval: 80,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog
      }
    });
    expect(updated.strategy.suspectedRiskAction).toBe(ModerationRiskActionEnum.passAndLog);
    expect(updated.strategy.serviceExceptionAction).toBe(UNKNOWN_ENUM_VALUE);

    mocks.POST.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 'rec-1',
          stage: ModerationStageEnum.entry,
          verdict: 'block',
          actionTaken: ModerationActionEnum.block,
          content: 'blocked'
        },
        {
          _id: 'rec-2',
          stage: 'future_stage',
          verdict: 'future_verdict',
          actionTaken: 'future_action',
          content: 'future'
        }
      ]
    });

    const records = await postAdminGetModerationRecords({ offset: 0, pageSize: 20 });
    expect(records.list[0]).toMatchObject({
      stage: ModerationStageEnum.entry,
      verdict: 'block',
      actionTaken: ModerationActionEnum.block
    });
    expect(records.list[1]).toMatchObject({
      stage: UNKNOWN_ENUM_VALUE,
      verdict: UNKNOWN_ENUM_VALUE,
      actionTaken: UNKNOWN_ENUM_VALUE,
      content: 'future'
    });

    mocks.POST.mockResolvedValueOnce({
      verdict: 'future_verdict',
      provider: 'baidu',
      hits: [],
      keywords: []
    });

    const checked = await postAdminCheckModeration({
      pluginId: 'baidu-moderation',
      input: { content: 'test' }
    });
    expect(checked.verdict).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('normalizes usage sources and channels at the client read boundary', async () => {
    mocks.POST.mockResolvedValueOnce({
      total: 2,
      context: {
        canManageMembers: true,
        scope: 'team',
        subjectFilter: { type: 'member', ids: [] },
        selectedItems: [],
        notices: [],
        selectionChanged: false,
        scopeChanged: false,
        resetPagination: false
      },
      list: [
        {
          id: 'u1',
          source: UsageSourceEnum.fastgpt,
          sourceChannel: 'web',
          appName: 'A',
          totalPoints: 1,
          list: [],
          sourceMember: { name: 'Alice', avatar: '', status: TeamMemberStatusEnum.active }
        },
        {
          id: 'u2',
          source: 'future_channel',
          sourceChannel: 'future_channel',
          appName: 'B',
          totalPoints: 2,
          list: [
            {
              moduleName: 'Tool',
              amount: 2,
              relatedObjectType: 'future_object_type'
            }
          ],
          sourceMember: { name: 'Bob', avatar: '', status: 'future_status' }
        }
      ]
    });

    const res = await getUserUsages({
      subjectFilter: { type: 'member', ids: [] },
      dateStart: '2026-01-01T00:00:00.000Z',
      dateEnd: '2026-01-02T00:00:00.000Z',
      pageNum: 1,
      pageSize: 20
    });
    expect(res.list.map((item) => item.source)).toEqual([
      UsageSourceEnum.fastgpt,
      UNKNOWN_ENUM_VALUE
    ]);
    expect(res.list[1].list[0].relatedObjectType).toBeUndefined();
    expect(res.list.map((item) => item.sourceMember?.status)).toEqual([
      TeamMemberStatusEnum.active,
      UNKNOWN_ENUM_VALUE
    ]);

    expect(res.list.map((item) => item.sourceChannel)).toEqual(['web', undefined]);
  });

  it('normalizes OpenAPI tag types to unknown for cross-version tags on list, create, and key list', async () => {
    mocks.GET.mockResolvedValueOnce([
      { _id: 't1', name: 'A', type: 'custom', order: 1 },
      { _id: 't2', name: 'B', type: 'managed', order: 2 }
    ]);
    const tags = await getOpenApiTags();
    expect(tags.map((tag) => tag.type)).toEqual(['custom', UNKNOWN_ENUM_VALUE]);

    mocks.POST.mockResolvedValueOnce({ _id: 't3', name: 'C', type: 'future_tag_type', order: 0 });
    const created = await createOpenApiTag({ name: 'C' });
    expect(created.type).toBe(UNKNOWN_ENUM_VALUE);

    mocks.GET.mockResolvedValueOnce([
      {
        _id: 'k1',
        name: 'Personal Key',
        tags: [
          { _id: 't1', name: 'A', type: 'custom', order: 1 },
          { _id: 't2', name: 'B', type: 'managed', order: 2 }
        ]
      }
    ]);
    const keys = await getOpenApiKeys();
    expect(keys[0].tags.map((tag) => tag.type)).toEqual(['custom', UNKNOWN_ENUM_VALUE]);
  });

  it('preserves default policy actions when server omits optional action fields', async () => {
    mocks.GET.mockResolvedValueOnce({
      enabled: false,
      hooks: { userInput: true, modelInput: true, finalOutput: true },
      strategy: { streamInterval: 60 }
    });
    const policy = await getAdminModerationPolicy();
    expect(policy.strategy.suspectedRiskAction).toBe(ModerationRiskActionEnum.blockAndLog);
    expect(policy.strategy.serviceExceptionAction).toBe(ModerationExceptionActionEnum.pass);
  });

  it('guards null publishSource, non-finite chart counts, and resume chat record file types', async () => {
    mocks.POST.mockResolvedValueOnce({
      list: [
        {
          _id: 'log-1',
          chatId: 'c-1',
          source: 'future_source',
          publishSource: null,
          updateTime: '2026-11-01T00:00:00.000Z'
        }
      ]
    });
    const logs = await searchAppChatLogs({
      appId: 'app-1',
      dateStart: '2026-11-01T00:00:00.000Z',
      dateEnd: '2026-11-02T00:00:00.000Z'
    });
    expect(logs.list[0].source).toBe(ChatSourceEnum.unknown);
    expect(logs.list[0].publishSource).toBeUndefined();

    mocks.POST.mockResolvedValueOnce({
      userData: [
        {
          timestamp: 1,
          summary: {
            userCount: 1,
            newUserCount: 1,
            retentionUserCount: 0,
            points: 0,
            inputTokens: 0,
            outputTokens: 0,
            sourceCountMap: {
              online: 2,
              future_a: Number.NaN,
              future_b: Number.POSITIVE_INFINITY,
              future_c: 3
            }
          }
        }
      ],
      chatData: [],
      appData: []
    });
    const chart = await getAppChartData({
      appId: 'app-1',
      dateStart: '2026-11-01T00:00:00.000Z',
      dateEnd: '2026-11-02T00:00:00.000Z',
      userTimespan: 'day',
      chatTimespan: 'day',
      appTimespan: 'day'
    } as Parameters<typeof getAppChartData>[0]);
    expect(chart.userData[0].summary.sourceCountMap).toEqual({
      [ChatSourceEnum.online]: 2,
      [ChatSourceEnum.unknown]: 3
    });

    const normalizedRecord = normalizeChatRecordFileTypes({
      obj: ChatRoleEnum.Human,
      value: [{ file: { type: 'future_attachment', name: 'x.bin', url: 'https://x' } }]
    });
    expect(normalizedRecord.value[0].file.type).toBe(ChatFileTypeEnum.unknown);

    mocks.POST.mockResolvedValueOnce({ type: ChatFileTypeEnum.document, filename: 'a.pdf' });
    await expect(inferUrlFileType({ url: 'https://example.com/a.pdf' })).resolves.toEqual({
      type: ChatFileTypeEnum.document,
      filename: 'a.pdf'
    });
    mocks.POST.mockResolvedValueOnce({ type: 'archive', filename: 'a.zip' });
    await expect(inferUrlFileType({ url: 'https://example.com/a.zip' })).resolves.toEqual({
      type: ChatFileTypeEnum.unknown,
      filename: 'a.zip'
    });
    mocks.POST.mockResolvedValueOnce({ type: ChatFileTypeEnum.file, filename: 'legacy.bin' });
    await expect(inferUrlFileType({ url: 'https://example.com/legacy.bin' })).resolves.toEqual({
      type: ChatFileTypeEnum.unknown,
      filename: 'legacy.bin'
    });
    mocks.POST.mockResolvedValueOnce(null);
    await expect(inferUrlFileType({ url: 'https://example.com/bad' })).rejects.toThrow(TypeError);
  });
});
