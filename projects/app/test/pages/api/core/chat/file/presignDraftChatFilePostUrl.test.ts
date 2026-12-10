import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { skillDebugFileSelectConfig } from '@fastgpt/global/core/ai/skill/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  getAllowedExtensionsFromFileSelectConfig,
  getUploadExtensionRulesFromFileSelectConfig
} from '@fastgpt/service/common/s3/utils/uploadConstraints';
import type { ApiRequestProps } from '@fastgpt/service/type/next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handler: undefined as ((req: ApiRequestProps) => Promise<unknown>) | undefined,
  authChatTargetCrud: vi.fn(),
  getTeamFileUploadLimits: vi.fn(),
  assertUploadRateLimit: vi.fn(),
  createUploadChatFileURL: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: (req: ApiRequestProps) => Promise<unknown>) => {
    mocks.handler = handler;
    return handler;
  }
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@fastgpt/service/support/wallet/sub/service', () => ({
  getTeamFileUploadLimits: mocks.getTeamFileUploadLimits
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/upload', () => ({
  assertUploadRateLimit: mocks.assertUploadRateLimit
}));

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    createUploadChatFileURL: mocks.createUploadChatFileURL
  })
}));

import '@/pages/api/core/chat/file/presignDraftChatFilePostUrl';

const appId = '507f1f77bcf86cd799439011';
const chatId = 'chat-id';

const callHandler = (body: Record<string, unknown>) => {
  if (!mocks.handler) throw new Error('API handler not registered');
  return mocks.handler({
    body
  } as ApiRequestProps);
};

describe('presignDraftChatFilePostUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId: 'team-id',
      uid: 'user-id'
    });
    mocks.getTeamFileUploadLimits.mockResolvedValue({
      maxUploadFileCount: 20,
      maxUploadFileSize: 15
    });
    mocks.createUploadChatFileURL.mockResolvedValue({
      url: 'https://example.com/upload-token',
      key: 'chat/app/user/chat/tool.exe',
      headers: {
        'content-type': 'application/octet-stream'
      },
      maxSize: 15 * 1024 * 1024
    });
  });

  it('allows an App editor to use an unsaved custom extension config', async () => {
    await expect(
      callHandler({
        filename: 'tool.exe',
        appId,
        chatId,
        fileSelectConfig: {
          canSelectCustomFileExtension: true,
          customFileExtensionList: ['.exe']
        }
      })
    ).resolves.toMatchObject({
      url: 'https://example.com/upload-token'
    });

    expect(mocks.authChatTargetCrud).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        authToken: true,
        authApiKey: true,
        per: WritePermissionVal
      })
    );
    expect(mocks.createUploadChatFileURL).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        allowedExtensions: ['.exe'],
        extensionRules: [
          {
            extension: '.exe',
            source: 'custom',
            verification: 'opaque'
          }
        ]
      })
    );
  });

  it('rejects a read-only App caller before signing the upload URL', async () => {
    mocks.authChatTargetCrud.mockRejectedValueOnce(new Error('forbidden'));

    await expect(
      callHandler({
        filename: 'tool.exe',
        appId,
        chatId,
        fileSelectConfig: {
          canSelectCustomFileExtension: true,
          customFileExtensionList: ['.exe']
        }
      })
    ).rejects.toThrow('forbidden');

    expect(mocks.createUploadChatFileURL).not.toHaveBeenCalled();
  });

  it('requires Skill write permission for Skill Edit uploads', async () => {
    const skillId = '507f1f77bcf86cd799439012';
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      teamId: 'team-id',
      uid: 'user-id'
    });

    await expect(
      callHandler({
        filename: 'notes.txt',
        skillId,
        chatId,
        fileSelectConfig: {
          canSelectFile: true
        }
      })
    ).resolves.toMatchObject({
      url: 'https://example.com/upload-token'
    });

    expect(mocks.authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        per: WritePermissionVal
      })
    );
    expect(mocks.authChatTargetCrud).toHaveBeenCalledOnce();
  });

  it('uses server-authoritative skillDebugFileSelectConfig and allowAnyFileType only for Skill Edit', async () => {
    const skillId = '507f1f77bcf86cd799439012';
    const expectedSkillExtensions = getAllowedExtensionsFromFileSelectConfig(
      skillDebugFileSelectConfig
    );
    const expectedSkillRules = getUploadExtensionRulesFromFileSelectConfig(
      skillDebugFileSelectConfig
    );

    // 即使客户端传收窄或空配置，skillEdit 仍强制使用服务端权威配置，防止绕过内置格式内容校验。
    for (const clientConfig of [{ canSelectFile: true }, {}]) {
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        teamId: 'team-id',
        uid: 'user-id'
      });

      await expect(
        callHandler({
          filename: 'assets.zip',
          skillId,
          chatId,
          fileSelectConfig: clientConfig
        })
      ).resolves.toMatchObject({
        url: 'https://example.com/upload-token'
      });

      expect(mocks.createUploadChatFileURL).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: skillId,
          filename: 'assets.zip',
          allowedExtensions: expectedSkillExtensions,
          extensionRules: expectedSkillRules,
          allowAnyFileType: true
        })
      );
    }

    // 普通 App 编辑态草稿沿用客户端草稿配置，且不开启 allowAnyFileType。
    await expect(
      callHandler({
        filename: 'assets.zip',
        appId,
        chatId,
        fileSelectConfig: { canSelectFile: true }
      })
    ).resolves.toMatchObject({
      url: 'https://example.com/upload-token'
    });
    expect(mocks.createUploadChatFileURL).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        allowedExtensions: getAllowedExtensionsFromFileSelectConfig({ canSelectFile: true }),
        extensionRules: getUploadExtensionRulesFromFileSelectConfig({ canSelectFile: true }),
        allowAnyFileType: false
      })
    );
  });

  it('rejects ChatAgentHelper targets from the draft endpoint', async () => {
    await expect(
      callHandler({
        filename: 'notes.txt',
        appId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        chatId,
        fileSelectConfig: {
          canSelectFile: true
        }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.authChatTargetCrud).not.toHaveBeenCalled();
    expect(mocks.createUploadChatFileURL).not.toHaveBeenCalled();
  });

  it('rejects draft uploads when no file type is enabled', async () => {
    await expect(
      callHandler({
        filename: 'notes.txt',
        appId,
        chatId,
        fileSelectConfig: {}
      })
    ).rejects.toBe(S3ErrEnum.fileUploadDisabled);

    expect(mocks.createUploadChatFileURL).not.toHaveBeenCalled();
  });

  it('does not accept an external-link-only target', async () => {
    await expect(
      callHandler({
        filename: 'notes.txt',
        chatId,
        fileSelectConfig: {
          canSelectFile: true
        },
        outLinkAuthData: {
          shareId: 'share-id',
          outLinkUid: 'share-user-id'
        }
      })
    ).rejects.toBeDefined();

    expect(mocks.authChatTargetCrud).not.toHaveBeenCalled();
  });

  it('rejects when authChatTargetCrud returns undefined uid', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId: 'team-id',
      uid: undefined
    });

    await expect(
      callHandler({
        filename: 'notes.txt',
        appId,
        chatId,
        fileSelectConfig: {
          canSelectFile: true
        }
      })
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    expect(mocks.createUploadChatFileURL).not.toHaveBeenCalled();
  });
});
