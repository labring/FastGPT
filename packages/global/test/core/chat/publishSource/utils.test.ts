import { describe, expect, it } from 'vitest';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import {
  buildChatPublishSourceExpr,
  buildChatPublishSourceFilter
} from '@fastgpt/global/core/chat/publishSource/utils';

describe('buildChatPublishSourceExpr & buildChatPublishSourceFilter', () => {
  it('normalizes valid sources and maps legacy/unknown values to unknown', () => {
    expect(buildChatPublishSourceExpr()).toEqual({
      $let: {
        vars: { source: { $ifNull: ['$publishSource.type', '$source'] } },
        in: {
          $cond: [
            {
              $in: ['$$source', expect.arrayContaining([ChatSourceEnum.online, ChatSourceEnum.api])]
            },
            '$$source',
            ChatSourceEnum.unknown
          ]
        }
      }
    });
  });

  it('returns empty filter when sources is omitted and $expr filter when provided', () => {
    expect(buildChatPublishSourceFilter()).toEqual({});
    expect(buildChatPublishSourceFilter([])).toEqual({
      $expr: {
        $in: [buildChatPublishSourceExpr(), { $literal: [] }]
      }
    });
    expect(buildChatPublishSourceFilter([ChatSourceEnum.share, ChatSourceEnum.unknown])).toEqual({
      $expr: {
        $in: [
          buildChatPublishSourceExpr(),
          { $literal: [ChatSourceEnum.share, ChatSourceEnum.unknown] }
        ]
      }
    });
  });
});
