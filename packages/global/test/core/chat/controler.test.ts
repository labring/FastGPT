import { describe, expect, it } from 'vitest';
import { ChatGenerateStatusEnum, ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { StreamNoNeedToBeResumeSchema } from '@fastgpt/global/openapi/core/ai/api';
import { StopV2ChatResponseSchema } from '@fastgpt/global/openapi/core/chat/controler/api';
import { GetFeedbackRecordIdsBodyRawSchema } from '@fastgpt/global/openapi/core/chat/feedback/api';
import {
  GetHistoriesBodyRawSchema,
  GetHistoriesResponseSchema,
  GetHistoryStatusResponseSchema
} from '@fastgpt/global/openapi/core/chat/history/api';
import { GetRecordsV2BodyRawSchema } from '@fastgpt/global/openapi/core/chat/record/api';

const appId = '68ad85a7463006c963799a05';

describe('StopV2ChatResponseSchema', () => {
  it('parses immediate stop acknowledgement with conservative runtime status', () => {
    const result = StopV2ChatResponseSchema.parse({
      success: true,
      completed: false,
      chatGenerateStatus: ChatGenerateStatusEnum.generating
    });

    expect(result).toEqual({
      success: true,
      completed: false,
      chatGenerateStatus: ChatGenerateStatusEnum.generating
    });
  });

  it('degrades unknown numeric chatGenerateStatus to done across stop, resume, and history responses', () => {
    expect(
      StopV2ChatResponseSchema.parse({
        success: true,
        completed: false,
        chatGenerateStatus: 99
      }).chatGenerateStatus
    ).toBe(ChatGenerateStatusEnum.done);

    expect(
      StreamNoNeedToBeResumeSchema.parse({
        chatGenerateStatus: 99,
        hasBeenRead: true,
        records: { list: [], total: 0, hasMorePrev: false, hasMoreNext: false }
      }).chatGenerateStatus
    ).toBe(ChatGenerateStatusEnum.done);

    expect(
      GetHistoriesResponseSchema.parse({
        total: 2,
        list: [
          {
            appId,
            chatId: 'c1',
            title: 'T1',
            updateTime: '2026-01-01T00:00:00Z',
            chatGenerateStatus: 99
          },
          { appId, chatId: 'c2', title: 'T2', updateTime: '2026-01-01T00:00:00Z' }
        ]
      }).list.map((item) => item.chatGenerateStatus)
    ).toEqual([ChatGenerateStatusEnum.done, undefined]);

    expect(
      GetHistoryStatusResponseSchema.parse({
        list: [
          { chatId: 'c1', updateTime: '2026-01-01T00:00:00Z', chatGenerateStatus: 2 },
          { chatId: 'c2', updateTime: '2026-01-01T00:00:00Z', chatGenerateStatus: 0 }
        ]
      }).list.map((item) => item.chatGenerateStatus)
    ).toEqual([ChatGenerateStatusEnum.done, ChatGenerateStatusEnum.generating]);
  });

  it('strictly rejects unknown query filter enums for histories, feedback, and records projection', () => {
    expect(
      GetHistoriesBodyRawSchema.safeParse({ appId, source: ChatSourceEnum.online }).success
    ).toBe(true);
    expect(GetHistoriesBodyRawSchema.safeParse({ appId, source: 'future_source' }).success).toBe(
      false
    );
    expect(
      GetFeedbackRecordIdsBodyRawSchema.safeParse({
        appId,
        chatId: 'c1',
        feedbackType: 'future_feedback'
      }).success
    ).toBe(false);
    expect(
      GetRecordsV2BodyRawSchema.safeParse({ appId, chatId: 'c1', type: 'future_projection' })
        .success
    ).toBe(false);
  });

  it('requires completed flag', () => {
    expect(() =>
      StopV2ChatResponseSchema.parse({
        success: true
      })
    ).toThrow();
  });
});
