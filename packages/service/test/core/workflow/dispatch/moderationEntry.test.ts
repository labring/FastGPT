import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import {
  ChatEntryModerationError,
  isChatEntryModerationError
} from '@fastgpt/global/core/chat/error';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  ModerationActionEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import * as checkerMod from '../../../../core/plugin/moderation/checker';
import * as serviceMod from '../../../../core/plugin/moderation/service';
import { dispatchWorkFlow } from '../../../../core/workflow/dispatch';
import { createWorkflowResourceContext } from '../../../../core/workflow/dispatch/context/resource';
import {
  ChatGenerateStatusEnum,
  ChatSourceTypeEnum,
  ChatRoleEnum
} from '@fastgpt/global/core/chat/constants';
import { preChatRound } from '../../../../core/chat/utils/prepare';

const chatRepoOverrides = vi.hoisted<Partial<ChatRepository>>(() => ({}));
const chatItemRepoOverrides = vi.hoisted<Partial<ChatItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withChat = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

describe('dispatchWorkFlow Entry Guard integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetDalRepoOverrides(chatRepoOverrides);
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('rejects dispatchWorkFlow immediately when entry moderation fails and does not execute nodes', async () => {
    vi.spyOn(serviceMod, 'getModerationPolicy').mockResolvedValue({
      enabled: true,
      activePluginId: 'test-plugin',
      hooks: {
        userInput: true,
        modelInput: false,
        finalOutput: false
      },
      strategy: {
        streamInterval: 50,
        suspectedRiskAction: 'blockAndLog' as any,
        serviceExceptionAction: 'pass' as any
      }
    });

    vi.spyOn(checkerMod, 'checkContentByPolicy').mockResolvedValue({
      action: ModerationActionEnum.block,
      isPass: false,
      text: 'illegal prompt'
    });

    await expect(
      dispatchWorkFlow({
        apiVersion: 'v1',
        mode: 'chat',
        stream: false,
        chatId: 'chat_1',
        responseChatItemId: 'resp_1',
        query: [{ text: { content: 'illegal prompt' } }],
        variables: {},
        runtimeNodes: [],
        runtimeEdges: [],
        maxFileAmount: 5,
        maxBytesPerFile: 1024 * 1024,
        resourceContext: createWorkflowResourceContext({ resources: [], teamId: 'team_1' }),
        usageSource: 'fastgpt' as any,
        usageId: 'usage_1',
        concatUsage: vi.fn(),
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app_1',
          name: 'Test App',
          teamId: 'team_1',
          tmbId: 'tmb_1'
        },
        runningUserInfo: {
          username: 'user',
          teamName: 'team',
          memberName: 'member',
          contact: '',
          teamId: 'team_1',
          tmbId: 'tmb_1'
        },
        uid: 'user_1',
        histories: [],
        nodeResponseWriteConfig: {
          persistToDb: false,
          retainInMemory: false
        }
      })
    ).rejects.toThrow(new UserError(MODERATION_BLOCKED_ERROR_MESSAGE));
  });

  it('rejects preChatRound before persisting chat or chat items when entry moderation blocks user input', async () => {
    vi.spyOn(serviceMod, 'getModerationPolicy').mockResolvedValue({
      enabled: true,
      activePluginId: 'test-plugin',
      hooks: {
        userInput: true,
        modelInput: false,
        finalOutput: false
      },
      strategy: {
        streamInterval: 50,
        suspectedRiskAction: 'blockAndLog' as any,
        serviceExceptionAction: 'pass' as any
      }
    });

    vi.spyOn(checkerMod, 'checkContentByPolicy').mockResolvedValue({
      action: ModerationActionEnum.block,
      isPass: false,
      text: '甲基苯丙胺'
    });

    const chatCreateSpy = vi.fn();
    chatRepoOverrides.findPublishSourceGuardBySourceChatId = chatCreateSpy;
    chatRepoOverrides.createPublishSourceChat = chatCreateSpy;
    chatRepoOverrides.compareAndSetPublishSource = chatCreateSpy;
    const chatItemCreateSpy = vi.fn();
    chatItemRepoOverrides.createMany = chatItemCreateSpy;

    let caughtError: unknown;
    try {
      await preChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '67e0d5535c02d1d5cdede71f',
        chatId: 'blocked-chat-id',
        teamId: '654a4107c32f3bf5f998452f',
        tmbId: '65ab7007462ada7dbb899948',
        source: 'online' as any,
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: '甲基苯丙胺' } }]
        },
        responseChatItemId: 'blocked-resp-id'
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(ChatEntryModerationError);
    expect(isChatEntryModerationError(caughtError)).toBe(true);
    expect(getErrText(caughtError)).toBe(MODERATION_BLOCKED_ERROR_MESSAGE);
    expect(chatCreateSpy).not.toHaveBeenCalled();
    expect(chatItemCreateSpy).not.toHaveBeenCalled();
    // 入口审核拦截必须释放已获取的租约，允许用户修改输入后立即重试。
    const { getChatGenerationStatuses } = await import('../../../../core/chat/generationLease');
    const statuses = await getChatGenerationStatuses({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '67e0d5535c02d1d5cdede71f',
      chatIds: ['blocked-chat-id']
    });
    expect(statuses.get('blocked-chat-id')).toBe(ChatGenerateStatusEnum.done);
  });

  it('still checks variables in dispatchWorkFlow when preChatRound omitted variables without re-checking query', async () => {
    vi.spyOn(serviceMod, 'getModerationPolicy').mockResolvedValue({
      enabled: true,
      activePluginId: 'test-plugin',
      hooks: {
        userInput: true,
        modelInput: false,
        finalOutput: false
      },
      strategy: {
        streamInterval: 50,
        suspectedRiskAction: 'blockAndLog' as any,
        serviceExceptionAction: 'pass' as any
      }
    });

    const checkSpy = vi
      .spyOn(checkerMod, 'checkContentByPolicy')
      .mockImplementation(async ({ text }) => ({
        action: text === 'blocked-var' ? ModerationActionEnum.block : ModerationActionEnum.pass,
        isPass: text !== 'blocked-var',
        text
      }));

    await preChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '67e0d5535c02d1d5cdede71f',
      chatId: 'NO_RECORD_HISTORIES',
      teamId: '654a4107c32f3bf5f998452f',
      tmbId: '65ab7007462ada7dbb899948',
      source: 'online' as any,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'safe question' } }]
      },
      responseChatItemId: 'resp-missing-vars'
    });

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(checkSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetField: 'query', text: 'safe question' })
    );

    await expect(
      dispatchWorkFlow({
        apiVersion: 'v1',
        mode: 'chat',
        stream: false,
        chatId: 'NO_RECORD_HISTORIES',
        responseChatItemId: 'resp-missing-vars',
        query: [{ text: { content: 'safe question' } }],
        variables: { customField: 'blocked-var' },
        runtimeNodes: [],
        runtimeEdges: [],
        maxFileAmount: 5,
        maxBytesPerFile: 1024 * 1024,
        resourceContext: createWorkflowResourceContext({
          resources: [],
          teamId: '654a4107c32f3bf5f998452f'
        }),
        usageSource: 'fastgpt' as any,
        usageId: 'usage_1',
        concatUsage: vi.fn(),
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '67e0d5535c02d1d5cdede71f',
          name: 'Test App',
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        runningUserInfo: {
          username: 'user',
          teamName: 'team',
          memberName: 'member',
          contact: '',
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        uid: 'user_1',
        histories: [],
        nodeResponseWriteConfig: {
          persistToDb: false,
          retainInMemory: false
        }
      })
    ).rejects.toThrow(new UserError(MODERATION_BLOCKED_ERROR_MESSAGE));

    // query was NOT re-checked; only variable.customField was checked
    expect(checkSpy).toHaveBeenCalledTimes(2);
    expect(checkSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetField: 'variable.customField', text: 'blocked-var' })
    );
  });
});
