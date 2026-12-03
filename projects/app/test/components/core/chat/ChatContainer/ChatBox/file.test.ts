import { describe, expect, it } from 'vitest';
import { ChatFileTypeEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  getUploadChatFileType,
  isChatFileAllowedBySelectConfig,
  resolveChatFileUploadMode
} from '@/components/core/chat/ChatContainer/ChatBox/utils/file';
import { ChatTypeEnum } from '@/components/core/chat/ChatContainer/ChatBox/constants';

describe('resolveChatFileUploadMode', () => {
  it('uses draft mode for App tests and Skill Edit', () => {
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.test,
        sourceType: ChatSourceTypeEnum.app
      })
    ).toBe('draft');
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.test,
        sourceType: ChatSourceTypeEnum.skillEdit
      })
    ).toBe('draft');
  });

  it('keeps runtime mode for regular chats, Home Chat, shares and auxiliary generators', () => {
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.chat,
        sourceType: ChatSourceTypeEnum.app
      })
    ).toBe('runtime');
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.home,
        sourceType: ChatSourceTypeEnum.app
      })
    ).toBe('runtime');
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.share,
        sourceType: ChatSourceTypeEnum.app
      })
    ).toBe('runtime');
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.test,
        sourceType: ChatSourceTypeEnum.chatAgentHelper
      })
    ).toBe('runtime');
    expect(
      resolveChatFileUploadMode({
        chatType: ChatTypeEnum.test,
        sourceType: ChatSourceTypeEnum.workflowBuilder
      })
    ).toBe('runtime');
  });
});

describe('getUploadChatFileType', () => {
  it('detects image, audio and video mime types', () => {
    expect(getUploadChatFileType({ type: 'image/png' } as File)).toBe(ChatFileTypeEnum.image);
    expect(getUploadChatFileType({ type: 'audio/mpeg' } as File)).toBe(ChatFileTypeEnum.audio);
    expect(getUploadChatFileType({ type: 'video/mp4' } as File)).toBe(ChatFileTypeEnum.video);
  });

  it('distinguishes supported documents from unknown formats', () => {
    expect(getUploadChatFileType({ name: 'report.pdf', type: 'application/pdf' } as File)).toBe(
      ChatFileTypeEnum.document
    );
    expect(getUploadChatFileType({ name: 'archive.zip', type: '' } as File)).toBe(
      ChatFileTypeEnum.unknown
    );
  });

  it('matches media MIME types strictly by prefix so disk images are not treated as images', () => {
    expect(
      getUploadChatFileType({
        name: 'installer.dmg',
        type: 'application/x-apple-diskimage'
      })
    ).toBe(ChatFileTypeEnum.unknown);
    expect(
      getUploadChatFileType({
        name: 'ubuntu.iso',
        type: 'application/x-iso9660-image'
      })
    ).toBe(ChatFileTypeEnum.unknown);
    expect(
      getUploadChatFileType({
        name: 'disk.img',
        type: 'application/x-raw-disk-image'
      })
    ).toBe(ChatFileTypeEnum.unknown);
    expect(
      getUploadChatFileType({
        name: 'tool.AppImage',
        type: 'application/x-iso9660-appimage'
      })
    ).toBe(ChatFileTypeEnum.unknown);
    expect(getUploadChatFileType({ name: 'photo.bin', type: ' IMAGE/PNG ' })).toBe(
      ChatFileTypeEnum.image
    );
  });
});

describe('isChatFileAllowedBySelectConfig', () => {
  it('allows configured document and image extensions', () => {
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'README.MD', type: 'text/markdown' },
        fileSelectConfig: { canSelectFile: true }
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'photo.png', type: '' },
        fileSelectConfig: { canSelectImg: true }
      })
    ).toBe(true);
  });

  it('allows configured audio, video and custom extensions', () => {
    const fileSelectConfig = {
      canSelectAudio: true,
      canSelectVideo: true,
      canSelectCustomFileExtension: true,
      customFileExtensionList: ['dat']
    };

    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'VOICE.MP3', type: 'audio/mpeg' },
        fileSelectConfig
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'movie.webm', type: 'video/webm' },
        fileSelectConfig
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'binary.dat', type: 'application/octet-stream' },
        fileSelectConfig
      })
    ).toBe(true);
  });

  it('rejects extensions whose category is disabled even when MIME claims media', () => {
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'voice.mp3', type: 'audio/mpeg' },
        fileSelectConfig: { canSelectAudio: false, canSelectFile: true }
      })
    ).toBe(false);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'payload.exe', type: 'audio/mpeg' },
        fileSelectConfig: { canSelectAudio: true }
      })
    ).toBe(false);
  });

  it('uses configured media MIME fallback only when filename has no extension', () => {
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'clipboard-audio', type: 'audio/mpeg' },
        fileSelectConfig: { canSelectAudio: true }
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'clipboard-audio', type: 'audio/mpeg' },
        fileSelectConfig: { canSelectAudio: false }
      })
    ).toBe(false);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'clipboard-image', type: 'image/png' },
        fileSelectConfig: { canSelectImg: true }
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'clipboard-video', type: 'video/mp4' },
        fileSelectConfig: { canSelectVideo: true }
      })
    ).toBe(true);
    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'unknown', type: 'application/octet-stream' },
        fileSelectConfig: { canSelectFile: true }
      })
    ).toBe(false);
  });

  it('allows arbitrary file types only for Skill Edit when upload is enabled', () => {
    for (const file of [
      { name: 'bundle.zip', type: 'application/zip' },
      { name: 'archive.tar.gz', type: 'application/gzip' },
      { name: 'script.ts', type: '' },
      { name: 'Dockerfile', type: 'application/octet-stream' }
    ]) {
      expect(
        isChatFileAllowedBySelectConfig({
          file,
          fileSelectConfig: { canSelectFile: true },
          sourceType: ChatSourceTypeEnum.skillEdit
        })
      ).toBe(true);
      expect(
        isChatFileAllowedBySelectConfig({
          file,
          fileSelectConfig: { canSelectFile: true },
          sourceType: ChatSourceTypeEnum.app
        })
      ).toBe(false);
    }

    expect(
      isChatFileAllowedBySelectConfig({
        file: { name: 'bundle.zip', type: 'application/zip' },
        fileSelectConfig: {},
        sourceType: ChatSourceTypeEnum.skillEdit
      })
    ).toBe(false);
  });
});
