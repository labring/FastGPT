import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '@/pages/api/core/chat/outLink/init';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatGenerateStatusEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  brandingEnabled: true,
  auth: vi.fn(),
  entitlement: vi.fn(),
  uploadLimits: vi.fn(),
  correction: vi.fn<OutLinkRepository['updateById']>(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>,
  chatRepoOverrides: {} as Partial<ChatRepository>,
  chat: vi.fn<ChatRepository['findInitDetailBySourceChatId']>(),
  updateChat: vi.fn<ChatRepository['markAsRead']>(),
  app: vi.fn<AppRepository['findById']>()
}));
vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...actual,
    serviceEnv: {
      ...actual.serviceEnv,
      get SHOW_OUTLINK_BRAND() {
        return mocks.brandingEnabled;
      }
    }
  };
});
vi.mock('@fastgpt/service/support/permission/publish/authChat', () => ({
  authOutLink: mocks.auth
}));
vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamCanHideShareBrand: mocks.entitlement,
  getTeamFileUploadLimits: mocks.uploadLimits
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withOutLink = createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: mocks.outLinkRepoOverrides
  });
  const withChat = createDalRepoContainerMock({
    actual: withOutLink,
    tokenName: 'ChatRepository',
    overrides: mocks.chatRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'AppRepository',
    overrides: { findById: mocks.app }
  });
});
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: vi.fn(async () => ({ nodes: [], chatConfig: {} }))
}));
vi.mock('@fastgpt/service/core/chat/utils', () => ({
  presignVariablesFileUrls: vi.fn(async () => ({}))
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
const id = '68ad85a7463006c963799a05';
const leaseCache = new ChatGenerationLeaseCache();
const leaseParams = { sourceType: ChatSourceTypeEnum.app, sourceId: id, chatId: 'branding-chat' };
const leaseToken = 'branding-test-lease';
const request = (chatId?: string) =>
  handler(
    createNextHttpContext({
      method: 'GET',
      url: '/api/core/chat/outLink/init',
      query: {
        ...(chatId !== undefined ? { chatId } : {}),
        outLinkAuthData: JSON.stringify({ shareId: 'share', outLinkUid: 'visitor' })
      }
    }).req
  );
const auth = (brand?: boolean) =>
  mocks.auth.mockResolvedValue({
    uid: 'visitor',
    appId: id,
    outLinkConfig: {
      _id: id,
      teamId: id,
      appId: id,
      type: PublishChannelEnum.share,
      ...(brand !== undefined ? { isShowBrand: brand } : {})
    }
  });
beforeEach(() => {
  vi.clearAllMocks();
  resetDalRepoOverrides(mocks.outLinkRepoOverrides);
  resetDalRepoOverrides(mocks.chatRepoOverrides);
  mocks.outLinkRepoOverrides.updateById = mocks.correction;
  mocks.chatRepoOverrides.findInitDetailBySourceChatId = mocks.chat;
  mocks.chatRepoOverrides.markAsRead = mocks.updateChat;
  mocks.brandingEnabled = true;
  mocks.entitlement.mockResolvedValue(false);
  mocks.uploadLimits.mockResolvedValue({ maxUploadFileSize: 50, maxUploadFileCount: 10 });
  mocks.correction.mockResolvedValue({ shareId: 'share' });
  mocks.chat.mockResolvedValue(null);
  mocks.updateChat.mockResolvedValue(true);
  mocks.app.mockResolvedValue({
    _id: id,
    parentId: null,
    teamId: id,
    tmbId: id,
    name: 'App',
    avatar: undefined,
    intro: '',
    templateId: undefined,
    type: AppTypeEnum.workflow,
    modules: [],
    edges: [],
    chatConfig: {},
    resourceRefs: {},
    pluginData: undefined,
    scheduledTriggerConfig: undefined,
    publishedVersionId: undefined
  });
});
afterEach(async () => {
  await leaseCache.release({ params: leaseParams, token: leaseToken });
});

describe('outlink initialization branding', () => {
  it('keeps historical exemptions and emits only the rendering contract', async () => {
    auth();
    const result = await request();
    expect(result.branding).toEqual({ enabled: true, showBrand: false });
    expect(result.uploadLimits).toEqual({ maxUploadFileSize: 50, maxUploadFileCount: 10 });
    expect(mocks.uploadLimits).toHaveBeenCalledWith(id);
    expect(result).not.toHaveProperty('teamId');
    expect(result).not.toHaveProperty('canHideShareBrand');
    expect(mocks.entitlement).not.toHaveBeenCalled();
  });
  it('shows branding after entitlement loss and restores saved hiding after recovery without writes', async () => {
    auth(false);
    expect((await request()).branding).toEqual({ enabled: true, showBrand: true });
    expect(mocks.entitlement).toHaveBeenCalledWith(id);
    expect(mocks.correction).not.toHaveBeenCalled();

    mocks.entitlement.mockResolvedValue(true);
    expect((await request()).branding).toEqual({ enabled: true, showBrand: false });
    expect(mocks.correction).not.toHaveBeenCalled();
  });
  it('disables branding globally without writing the saved preference', async () => {
    mocks.brandingEnabled = false;
    auth(true);
    expect((await request()).branding).toEqual({ enabled: false, showBrand: false });
    expect(mocks.correction).not.toHaveBeenCalled();
  });
  it('does not resolve branding before share authentication succeeds', async () => {
    mocks.auth.mockRejectedValueOnce(new Error('not authorized'));
    await expect(request()).rejects.toThrow('not authorized');
    expect(mocks.entitlement).not.toHaveBeenCalled();
    expect(mocks.uploadLimits).not.toHaveBeenCalled();
    expect(mocks.correction).not.toHaveBeenCalled();
  });

  it('returns branding and the active Redis lease without marking the chat read', async () => {
    auth(true);
    mocks.chat.mockResolvedValue({
      _id: id,
      chatId: leaseParams.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: id,
      teamId: id,
      tmbId: id,
      outLinkUid: 'visitor',
      hasBeenRead: false
    });
    const lease = await leaseCache.tryAcquire({
      params: leaseParams,
      token: leaseToken,
      ttlMs: 60000
    });
    expect(lease.acquired).toBe(true);

    expect(await request(leaseParams.chatId)).toMatchObject({
      branding: { enabled: true, showBrand: true },
      chatGenerateStatus: ChatGenerateStatusEnum.generating,
      hasBeenRead: false
    });
    expect(mocks.updateChat).not.toHaveBeenCalled();
  });
  it('uses the idle lease status alongside branding despite a stale Mongo generation status', async () => {
    auth(true);
    mocks.chat.mockResolvedValue({
      _id: id,
      chatId: leaseParams.chatId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: id,
      teamId: id,
      tmbId: id,
      outLinkUid: 'visitor',
      hasBeenRead: false
    });

    expect(await request(leaseParams.chatId)).toMatchObject({
      branding: { enabled: true, showBrand: true },
      chatGenerateStatus: ChatGenerateStatusEnum.done,
      hasBeenRead: true
    });
    expect(mocks.updateChat).toHaveBeenCalledExactlyOnceWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: id,
      chatId: leaseParams.chatId
    });
  });
});
