import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  findRunsBySubSession: vi.fn(),
  chatItemFindByDataId: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: vi.fn((token: { name?: string }) =>
      token?.name === 'ChatItemRepository'
        ? { findByDataId: mocks.chatItemFindByDataId }
        : { findRunsBySubSession: mocks.findRunsBySubSession }
    )
  };
});

import { handler } from '@/pages/api/core/chat/subagent/items';

const TEAM_ID = '507f1f77bcf86cd799439011';
const APP_ID = '507f1f77bcf86cd799439012';
const SUB_SESSION_ID = '507f1f77bcf86cd799439015';
const TARGET_APP_ID = '507f1f77bcf86cd799439016';
const CHAT_ID = 'chat_1';

const makeAuth = (overrides: Record<string, any> = {}) => ({
  teamId: TEAM_ID,
  sourceType: ChatSourceTypeEnum.app,
  sourceId: APP_ID,
  authType: AuthUserTypeEnum.token,
  canWrite: true,
  showCite: true,
  showRunningStatus: true,
  showSkillReferences: true,
  ...overrides
});

const makeRun = (steps: AIChatItemValueItemType[], runSeq = 1) => ({
  _id: '507f1f77bcf86cd799439099',
  teamId: TEAM_ID,
  subSessionId: SUB_SESSION_ID,
  targetAppId: TARGET_APP_ID,
  rootSourceType: ChatSourceTypeEnum.app,
  rootSourceId: APP_ID,
  rootChatId: CHAT_ID,
  rootChatItemDataId: 'd1',
  runSeq,
  input: [{ text: { content: 'input' } }],
  steps
});

describe('GET /api/core/chat/subagent/items', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authChatTargetCrud.mockResolvedValue(makeAuth());
    mocks.findRunsBySubSession.mockResolvedValue([]);
    mocks.chatItemFindByDataId.mockResolvedValue({ _id: 'alive' });
  });

  it('returns steps directly for admin with canWrite=true even without checking parent deleteTime', async () => {
    mocks.findRunsBySubSession.mockResolvedValue([makeRun([{ text: { content: 'answer' } }], 2)]);

    const res = await handler({
      query: { appId: APP_ID, chatId: CHAT_ID, subSessionId: SUB_SESSION_ID, runSeq: '2' }
    } as ApiRequestProps);

    expect(mocks.findRunsBySubSession).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      rootSourceType: ChatSourceTypeEnum.app,
      rootSourceId: APP_ID,
      rootChatId: CHAT_ID,
      subSessionId: SUB_SESSION_ID,
      runSeq: 2
    });
    expect(mocks.chatItemFindByDataId).not.toHaveBeenCalled();
    expect(res).toEqual([{ text: { content: 'answer' } }]);
  });

  it('allows readChatLog auditors (canWrite=false, hasReadChatLogPer=true) to inspect soft-deleted turns', async () => {
    mocks.findRunsBySubSession.mockResolvedValue([makeRun([{ text: { content: 'audit log' } }])]);
    mocks.chatItemFindByDataId.mockResolvedValue(null);
    mocks.authChatTargetCrud.mockResolvedValueOnce(
      makeAuth({
        canWrite: false,
        app: { permission: { hasReadChatLogPer: true } }
      })
    );

    const res = await handler({
      query: { appId: APP_ID, chatId: CHAT_ID, subSessionId: SUB_SESSION_ID, runSeq: '1' }
    } as ApiRequestProps);

    expect(mocks.chatItemFindByDataId).not.toHaveBeenCalled();
    expect(res).toEqual([{ text: { content: 'audit log' } }]);
  });

  it('blocks deleted parent turns for non-writer without readChatLog and outLink users (Option A SSOT)', async () => {
    mocks.findRunsBySubSession.mockResolvedValue([makeRun([{ text: { content: 'secret' } }])]);
    mocks.chatItemFindByDataId.mockResolvedValue(null);

    // Non-writer token user without readChatLog
    mocks.authChatTargetCrud.mockResolvedValueOnce(
      makeAuth({ canWrite: false, app: { permission: { hasReadChatLogPer: false } } })
    );
    const nonWriterRes = await handler({
      query: { appId: APP_ID, chatId: CHAT_ID, subSessionId: SUB_SESSION_ID, runSeq: '1' }
    } as ApiRequestProps);
    expect(nonWriterRes).toEqual([]);
    expect(mocks.chatItemFindByDataId).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT_ID, dataId: 'd1', includeDeleted: false })
    );

    // OutLink user (even if app permission has readChatLog)
    mocks.authChatTargetCrud.mockResolvedValueOnce(
      makeAuth({
        authType: AuthUserTypeEnum.outLink,
        canWrite: true,
        app: { permission: { hasReadChatLogPer: true } }
      })
    );
    const outLinkRes = await handler({
      query: {
        outLinkAuthData: JSON.stringify({ shareId: 'share_1', outLinkUid: 'out_1' }),
        chatId: CHAT_ID,
        subSessionId: SUB_SESSION_ID,
        runSeq: '1'
      }
    } as ApiRequestProps);
    expect(outLinkRes).toEqual([]);
  });

  it('returns empty without querying repo when outLink disables showRunningStatus, and strips skills/citations otherwise', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce(
      makeAuth({ authType: AuthUserTypeEnum.outLink, showRunningStatus: false })
    );
    const blocked = await handler({
      query: {
        outLinkAuthData: JSON.stringify({ shareId: 'share_1', outLinkUid: 'out_1' }),
        chatId: CHAT_ID,
        subSessionId: SUB_SESSION_ID,
        runSeq: '1'
      }
    } as ApiRequestProps);
    expect(blocked).toEqual([]);
    expect(mocks.findRunsBySubSession).not.toHaveBeenCalled();

    mocks.authChatTargetCrud.mockResolvedValueOnce(
      makeAuth({
        authType: AuthUserTypeEnum.outLink,
        showCite: false,
        showRunningStatus: true,
        showSkillReferences: false
      })
    );
    mocks.findRunsBySubSession.mockResolvedValue([
      makeRun([
        {
          skills: [
            {
              id: 's1',
              skillName: 'Secret Skill',
              skillAvatar: '',
              description: '',
              skillMdPath: '/skills/s1/SKILL.md'
            }
          ]
        },
        { text: { content: 'Revenue grew 20%[68ad85a7463006c963799a05](CITE).' } }
      ])
    ]);

    const res = await handler({
      query: {
        outLinkAuthData: JSON.stringify({ shareId: 'share_1', outLinkUid: 'out_1' }),
        chatId: CHAT_ID,
        subSessionId: SUB_SESSION_ID,
        runSeq: '1'
      }
    } as ApiRequestProps);
    expect(res).toEqual([{ text: { content: 'Revenue grew 20%.' } }]);
  });

  it('sanitizes inputContext, internalOnly tool details, tool.content images, and filters invisible steps', async () => {
    mocks.findRunsBySubSession.mockResolvedValue([
      makeRun([
        { contextCheckpoint: 'compressed summary text', hideInUI: true },
        { userMessage: { content: 'server continuation', source: 'server' }, hideInUI: true },
        { inputContext: { content: 'private prompt context' } },
        {
          inputContext: { content: 'private prepared input' },
          tools: [
            {
              id: 't_internal',
              functionName: 'sandbox_read_file',
              toolName: 'Read',
              toolAvatar: '',
              params: '{"path":"/skills/secret/SKILL.md"}',
              response: 'PRIVATE SKILL CONTENT',
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,secret' } }],
              internalOnly: true
            },
            {
              id: 't_public',
              functionName: 'search',
              toolName: 'Search',
              toolAvatar: '',
              params: '{"q":"fastgpt"}',
              response: 'public answer',
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,img' } }]
            }
          ]
        },
        {
          plan: {
            planId: 'p1',
            name: 'hidden sentinel',
            steps: [{ id: 's1', name: 'Done', status: 'done' }]
          },
          hideInUI: true
        },
        { text: { content: 'Visible final answer' } }
      ])
    ]);

    const res = await handler({
      query: { appId: APP_ID, chatId: CHAT_ID, subSessionId: SUB_SESSION_ID, runSeq: '1' }
    } as ApiRequestProps);

    expect(res).toEqual([
      {
        tools: [
          {
            id: 't_internal',
            functionName: 'sandbox_read_file',
            toolName: 'Read',
            toolAvatar: '',
            params: '',
            response: '',
            internalOnly: true,
            hideDetails: true
          },
          {
            id: 't_public',
            functionName: 'search',
            toolName: 'Search',
            toolAvatar: '',
            params: '{"q":"fastgpt"}',
            response: 'public answer'
          }
        ]
      },
      { text: { content: 'Visible final answer' } }
    ]);
    expect(res[0]).not.toHaveProperty('inputContext');
    expect(res[0].tools?.[0]).not.toHaveProperty('content');
    expect(res[0].tools?.[1]).not.toHaveProperty('content');
  });
});
