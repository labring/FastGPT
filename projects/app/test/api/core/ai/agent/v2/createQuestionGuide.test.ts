import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getLLMModelData: vi.fn(),
  getDefaultModelData: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  createQuestionGuide: vi.fn(),
  pushQuestionGuideUsage: vi.fn(),
  getChatItems: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getModelData: mocks.getLLMModelData,
    getLLMModelData: mocks.getLLMModelData,
    getDefaultModelData: mocks.getDefaultModelData
  }),
  getTeamModelHandle: async () => ({
    getModelData: mocks.getLLMModelData,
    getLLMModelData: mocks.getLLMModelData,
    getDefaultModelData: mocks.getDefaultModelData
  })
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.getAuthorizedModelIds
}));
vi.mock('@fastgpt/service/core/ai/functions/createQuestionGuide', () => ({
  createQuestionGuide: mocks.createQuestionGuide
}));
vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: mocks.getChatItems
}));
vi.mock('@/service/support/wallet/usage/push', () => ({
  pushQuestionGuideUsage: mocks.pushQuestionGuideUsage
}));

import handler from '@/pages/api/core/ai/agent/v2/createQuestionGuide';
import genericHandler from '@/pages/api/core/ai/agent/createQuestionGuide';

const createHttpContext = (body: unknown) =>
  createNextHttpContext({
    method: 'POST',
    url: '/api/core/ai/agent/v2/createQuestionGuide',
    body
  });

describe('createQuestionGuide model resource permission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authChatTargetCrud.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000071'
    });
    mocks.getAppLatestVersion.mockResolvedValue({
      resources: [],
      chatConfig: {}
    });
    mocks.getLLMModelData.mockReturnValue({ modelId: 'model-id' });
    mocks.getChatItems.mockResolvedValue({ histories: [] });
  });

  it.each([
    [AuthUserTypeEnum.apikey, 'appRun', 'api', 'api'],
    [AuthUserTypeEnum.token, 'debug', 'web', 'fastgpt'],
    [AuthUserTypeEnum.outLink, 'appRun', 'share', 'shareLink']
  ])(
    'bills an authorized test chat by the current %s channel',
    async (authType, usageCategory, sourceChannel, source) => {
      const appId = '65f000000000000000000071';
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        authType,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chat: { source: ChatSourceEnum.test }
      });
      mocks.getLLMModelData.mockReturnValueOnce(undefined);
      mocks.getAuthorizedModelIds.mockResolvedValueOnce(new Set(['default-llm']));
      mocks.getDefaultModelData.mockReturnValueOnce({ modelId: 'default-llm' });
      mocks.createQuestionGuide.mockResolvedValueOnce({
        result: ['q1'],
        inputTokens: 1,
        outputTokens: 1
      });
      const { req, res } = createHttpContext({ appId, chatId: 'chat-id' });
      await expect(handler(req, res)).resolves.toEqual(['q1']);
      expect(mocks.createQuestionGuide).toHaveBeenCalledOnce();
      expect(mocks.pushQuestionGuideUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          origin: expect.objectContaining({ appId, usageCategory, sourceChannel, source })
        })
      );
    }
  );

  it.each([
    [AuthUserTypeEnum.token, 'web'],
    [AuthUserTypeEnum.apikey, 'api'],
    [AuthUserTypeEnum.outLink, 'share']
  ])(
    'charges the authorized application exactly once for a generic %s request',
    async (authType, sourceChannel) => {
      const sourceId = '65f000000000000000000071';
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        authType,
        sourceId,
        app: { name: 'Trusted' }
      });
      mocks.getDefaultModelData.mockReturnValueOnce({ modelId: 'default-llm' });
      mocks.createQuestionGuide.mockResolvedValueOnce({
        result: ['q1'],
        inputTokens: 2,
        outputTokens: 1
      });
      const auth =
        authType === AuthUserTypeEnum.outLink
          ? { outLinkAuthData: { shareId: 'link', outLinkUid: 'guest' } }
          : { appId: sourceId };
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/core/ai/agent/createQuestionGuide',
        body: {
          ...auth,
          messages: [{ role: 'user', content: 'Hello' }],
          relatedObjectName: 'Spoofed'
        }
      });
      await expect(genericHandler(req, res)).resolves.toEqual(['q1']);
      expect(mocks.authChatTargetCrud).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          authAppApiKey: false,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: auth.appId,
          outLinkAuthData: auth.outLinkAuthData
        })
      );
      expect(mocks.createQuestionGuide).toHaveBeenCalledOnce();
      expect(mocks.pushQuestionGuideUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          inputTokens: 2,
          outputTokens: 1,
          origin: expect.objectContaining({
            usageCategory: 'appRun',
            usageScene: 'appUsage',
            sourceChannel,
            appId: sourceId,
            relatedObjectName: 'Trusted'
          })
        })
      );
    }
  );

  it('stops before generation and billing if the generic entry has no authorized application', async () => {
    mocks.authChatTargetCrud.mockRejectedValueOnce(new Error('Denied'));
    const { req, res } = createNextHttpContext({
      method: 'POST',
      url: '/api/core/ai/agent/createQuestionGuide',
      body: { messages: [] }
    });
    await expect(genericHandler(req, res)).rejects.toThrow('Denied');
    expect(mocks.createQuestionGuide).not.toHaveBeenCalled();
    expect(mocks.pushQuestionGuideUsage).not.toHaveBeenCalled();
  });

  it('rejects a model that is not declared by the published App version', async () => {
    const { req, res } = createHttpContext({
      appId: '65f000000000000000000071',
      chatId: 'chat-id',
      questionGuide: { open: true, modelId: 'model-id' }
    });

    await expect(handler(req, res)).rejects.toMatchObject({ message: ModelErrEnum.unAuthModel });

    expect(mocks.createQuestionGuide).not.toHaveBeenCalled();
  });

  it('enforces model resource check when only legacy model is configured', async () => {
    const unauthorizedCtx = createHttpContext({
      appId: '65f000000000000000000071',
      chatId: 'chat-id',
      questionGuide: { open: true, model: 'legacy-model' }
    });
    await expect(handler(unauthorizedCtx.req, unauthorizedCtx.res)).rejects.toMatchObject({
      message: ModelErrEnum.unAuthModel
    });

    expect(mocks.createQuestionGuide).not.toHaveBeenCalled();

    mocks.getAppLatestVersion.mockResolvedValueOnce({
      resources: [{ type: 'model', id: 'model-id' }],
      chatConfig: {}
    });
    mocks.createQuestionGuide.mockResolvedValue({
      result: ['q1'],
      inputTokens: 1,
      outputTokens: 1
    });
    const authorizedCtx = createHttpContext({
      appId: '65f000000000000000000071',
      chatId: 'chat-id',
      questionGuide: { open: true, model: 'legacy-model' }
    });

    await expect(handler(authorizedCtx.req, authorizedCtx.res)).resolves.toEqual(['q1']);

    expect(mocks.createQuestionGuide).toHaveBeenCalledOnce();
  });

  it('uses outLink actor semantics when falling back to the default LLM for share links', async () => {
    const authorizedIds = new Set(['default-llm']);
    const defaultModel = { modelId: 'default-llm', model: 'gpt-4o-mini' };
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId: 'team-id',
      tmbId: 'publisher-tmb-id',
      isRoot: false,
      authType: AuthUserTypeEnum.outLink,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000071'
    });
    mocks.getLLMModelData.mockReturnValueOnce(undefined);
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(authorizedIds);
    mocks.getDefaultModelData.mockReturnValueOnce(defaultModel);
    mocks.createQuestionGuide.mockResolvedValueOnce({
      result: ['q1'],
      inputTokens: 1,
      outputTokens: 1
    });
    const { req, res } = createHttpContext({
      appId: '65f000000000000000000071',
      chatId: 'chat-id',
      outLinkAuthData: { shareId: 'share-id', outLinkUid: 'visitor-id' }
    });

    await expect(handler(req, res)).resolves.toEqual(['q1']);

    expect(mocks.getAuthorizedModelIds).toHaveBeenCalledExactlyOnceWith({
      actor: { source: 'outLink', teamId: 'team-id', tmbId: 'publisher-tmb-id' },
      handle: expect.anything()
    });
    expect(mocks.getDefaultModelData).toHaveBeenCalledExactlyOnceWith('llm', { authorizedIds });
  });

  it('uses member actor semantics when falling back to the default LLM for token callers', async () => {
    const authorizedIds = new Set(['default-llm']);
    const defaultModel = { modelId: 'default-llm', model: 'gpt-4o-mini' };
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      teamId: 'team-id',
      tmbId: 'member-tmb-id',
      isRoot: true,
      authType: AuthUserTypeEnum.token,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '65f000000000000000000071'
    });
    mocks.getLLMModelData.mockReturnValueOnce(undefined);
    mocks.getAuthorizedModelIds.mockResolvedValueOnce(authorizedIds);
    mocks.getDefaultModelData.mockReturnValueOnce(defaultModel);
    mocks.createQuestionGuide.mockResolvedValueOnce({
      result: ['q1'],
      inputTokens: 1,
      outputTokens: 1
    });
    const { req, res } = createHttpContext({
      appId: '65f000000000000000000071',
      chatId: 'chat-id'
    });

    await expect(handler(req, res)).resolves.toEqual(['q1']);

    expect(mocks.getAuthorizedModelIds).toHaveBeenCalledExactlyOnceWith({
      actor: { teamId: 'team-id', tmbId: 'member-tmb-id', isRoot: true },
      handle: expect.anything()
    });
    expect(mocks.getDefaultModelData).toHaveBeenCalledExactlyOnceWith('llm', { authorizedIds });
  });
});
