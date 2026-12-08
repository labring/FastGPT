import { JSDOM } from 'jsdom';
import React, { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useFieldArray, useForm } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileUpload } from '@/components/core/chat/ChatContainer/ChatBox/hooks/useFileUpload';
import type {
  ChatBoxInputFormType,
  UserInputFileItemType
} from '@/components/core/chat/ChatContainer/ChatBox/type';
import {
  ensureFileUploadId,
  getFileUploadId
} from '@/components/core/chat/ChatContainer/ChatBox/utils/uploadTask';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { FileUploadLimitsType } from '@fastgpt/global/common/file/limit';
import type { S3FileUploaderParams } from '@fastgpt/web/common/file/uploader/types';
import { WorkflowRuntimeContextProvider } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';

const mocks = vi.hoisted(() => ({
  member: 'member-a',
  presign: vi.fn(),
  upload: vi.fn(),
  abort: vi.fn(),
  uploadParams: [] as S3FileUploaderParams[],
  toast: vi.fn()
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { tmbId: mocks.member } }, teamPlanStatus: null })
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: { limit: { uploadFileMaxAmount: 10, uploadFileMaxSize: 500 } }
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/web/common/file/api', () => ({
  getUploadChatFilePresignedUrl: mocks.presign,
  getUploadDraftChatFilePresignedUrl: mocks.presign
}));
vi.mock('@fastgpt/web/common/file/uploader', () => ({
  S3FileUploader: class {
    constructor(params: S3FileUploaderParams) {
      mocks.uploadParams.push(params);
    }
    upload = mocks.upload;
    abort = mocks.abort;
  }
}));

describe('useFileUpload', () => {
  let dom: JSDOM;
  let root: Root;
  let mounted: boolean;
  let result: ReturnType<typeof useFileUpload>;
  let form: ReturnType<typeof useForm<ChatBoxInputFormType>>;
  const readers: Array<{
    result: string;
    error?: Error;
    onload: (() => void) | null;
    onerror: (() => void) | null;
    onabort: (() => void) | null;
    abort: ReturnType<typeof vi.fn>;
  }> = [];
  const Harness = ({
    chatId,
    autoUpload = false,
    sourceType = ChatSourceTypeEnum.app,
    renderFileInput = false,
    defaultFiles = []
  }: {
    chatId: string;
    autoUpload?: boolean;
    sourceType?: ChatSourceTypeEnum;
    renderFileInput?: boolean;
    defaultFiles?: UserInputFileItemType[];
  }) => {
    form = useForm<ChatBoxInputFormType>({ defaultValues: { input: '', files: defaultFiles } });
    const fileCtrl = useFieldArray({ control: form.control, name: 'files' });
    const upload = useFileUpload({
      fileCtrl,
      getValues: form.getValues,
      chatId,
      sourceTarget: { sourceType, sourceId: 'app' },
      fileSelectConfig: { canSelectFile: true, canSelectImg: true }
    });
    result = upload;
    const { uploadFiles, File: SelectFile } = upload;
    useEffect(() => {
      if (autoUpload) void uploadFiles();
    }, [autoUpload, uploadFiles, fileCtrl.fields]);
    return renderFileInput ? React.createElement(SelectFile, { onSelect: () => {} }) : null;
  };
  const render = async ({
    chatId = 'A',
    autoUpload = false,
    sourceType = ChatSourceTypeEnum.app,
    renderFileInput = false,
    fileUploadLimits,
    defaultFiles = []
  }: {
    chatId?: string;
    autoUpload?: boolean;
    sourceType?: ChatSourceTypeEnum;
    renderFileInput?: boolean;
    fileUploadLimits?: FileUploadLimitsType;
    defaultFiles?: UserInputFileItemType[];
  } = {}) => {
    const node = React.createElement(Harness, {
      chatId,
      autoUpload,
      sourceType,
      renderFileInput,
      defaultFiles
    });
    await act(async () =>
      root.render(
        fileUploadLimits
          ? React.createElement(
              WorkflowRuntimeContextProvider,
              {
                sourceTarget: { sourceType, sourceId: 'app' },
                chatId,
                fileUploadMode: 'runtime',
                fileUploadLimits
              },
              node
            )
          : node
      )
    );
    mounted = true;
  };
  beforeEach(() => {
    dom = new JSDOM('<div id="root"></div>', { url: 'https://fastgpt.example' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('FileList', dom.window.FileList);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'FileReader',
      class {
        result = 'data:image/png;base64,preview';
        error?: Error;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        abort = vi.fn(() => this.onabort?.());
        readAsDataURL() {
          readers.push(this);
        }
      }
    );
    readers.length = 0;
    mocks.uploadParams.length = 0;
    mocks.member = 'member-a';
    vi.clearAllMocks();
    mocks.presign.mockResolvedValue({ key: 'chat/file.pdf', previewUrl: 'https://preview' });
    mocks.upload.mockResolvedValue(undefined);
    mocks.abort.mockResolvedValue(undefined);
    root = createRoot(document.getElementById('root')!);
    mounted = false;
  });
  afterEach(async () => {
    if (mounted) await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it.each(['chat round trip', 'member', 'unmount', 'clear'] as const)(
    'settles pending reads and ignores late completion after %s',
    async (change) => {
      await render();
      let selected: Promise<unknown> = Promise.resolve();
      await act(async () => {
        selected = result.onSelectFile({
          files: [new dom.window.File(['image'], 'image.png', { type: 'image/png' })]
        });
      });
      expect(readers).toHaveLength(1);
      const lateLoad = readers[0].onload;
      if (change === 'unmount') {
        await act(async () => root.unmount());
        mounted = false;
      } else if (change === 'clear') {
        await act(async () => result.clearFiles());
      } else {
        if (change === 'member') mocks.member = 'member-b';
        await render({ chatId: change === 'chat round trip' ? 'B' : 'A' });
        expect(form.getValues('files')).toEqual([]);
        if (change === 'chat round trip') await render({ chatId: 'A' });
      }
      expect(readers[0].abort).toHaveBeenCalledOnce();
      await act(async () => {
        expect(await selected).toEqual([]);
        lateLoad?.();
      });
      expect(form.getValues('files')).toEqual([]);
      expect(mocks.presign).not.toHaveBeenCalled();
    }
  );

  it('cancels queued selections on switch even before the field array renders them', async () => {
    await render();
    let selected: Promise<unknown> = Promise.resolve();
    await act(async () => {
      selected = result.onSelectFile({
        files: [new dom.window.File(['text'], 'queued.pdf', { type: 'application/pdf' })]
      });
      root.render(React.createElement(Harness, { chatId: 'B' }));
    });
    await selected;
    expect(form.getValues('files')).toEqual([]);
    expect(mocks.presign).not.toHaveBeenCalled();
  });

  it('aborts an in-flight upload and removes queued files while retaining completed attachments', async () => {
    await render();
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['done'], 'done.pdf', { type: 'application/pdf' })]
      })
    );
    await act(async () => result.uploadFiles());
    const completed = form.getValues('files')[0];

    const upload = Promise.withResolvers<void>();
    mocks.upload.mockReturnValueOnce(upload.promise);
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['pending'], 'pending.pdf', { type: 'application/pdf' })]
      })
    );
    let uploading: Promise<unknown> = Promise.resolve();
    await act(async () => {
      uploading = result.uploadFiles();
    });
    const oldUpload = mocks.uploadParams[1];
    expect(mocks.presign.mock.calls[1][0].chatId).toBe('A');
    await act(async () => {
      oldUpload.onProgress?.(50, 100);
      oldUpload.onProgress?.(1, 0);
    });
    expect(form.getValues('files')[1].process).toBe(50);
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['queued'], 'queued.pdf', { type: 'application/pdf' })]
      })
    );
    expect(form.getValues('files')).toHaveLength(3);

    await render({ chatId: 'B' });
    expect(oldUpload.signal?.aborted).toBe(true);
    expect(form.getValues('files')).toEqual([completed]);
    await render({ chatId: 'A' });
    await act(async () => {
      oldUpload.onProgress?.(100, 100);
      upload.resolve();
      await uploading;
    });
    expect(form.getValues('files')).toEqual([completed]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('does not remove an attachment already restored for the next conversation', async () => {
    await render();
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['old'], 'old.pdf', { type: 'application/pdf' })]
      })
    );
    const restored = {
      id: 'new-file',
      uploadId: 'new-upload',
      key: 'chat/restored.pdf',
      url: 'https://restored',
      name: 'restored.pdf',
      type: 'file' as const,
      icon: 'icon',
      status: 1 as const
    };
    await act(async () => {
      form.setValue('files', [restored]);
      root.render(React.createElement(Harness, { chatId: 'B' }));
    });
    expect(form.getValues('files')).toEqual([restored]);
  });

  it('does not reassign an old pending file when automatic upload runs during a conversation switch', async () => {
    const presign = Promise.withResolvers<{ key: string; previewUrl: string }>();
    mocks.presign.mockReturnValueOnce(presign.promise);
    await render({ chatId: 'A', autoUpload: true });
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['old'], 'old.pdf', { type: 'application/pdf' })]
      })
    );
    const oldController = mocks.presign.mock.calls[0][1].cancelToken as AbortController;
    expect(mocks.presign.mock.calls[0][0].chatId).toBe('A');

    await render({ chatId: 'B', autoUpload: true });
    expect(oldController.signal.aborted).toBe(true);
    expect(form.getValues('files')).toEqual([]);
    expect(mocks.presign).toHaveBeenCalledOnce();
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['new'], 'new.pdf', { type: 'application/pdf' })]
      })
    );
    expect(mocks.presign).toHaveBeenCalledTimes(2);
    expect(mocks.presign.mock.calls[1][0].chatId).toBe('B');

    await act(async () => {
      presign.resolve({ key: 'chat/old.pdf', previewUrl: 'https://old' });
    });
    expect(form.getValues('files').map((file) => file.name)).toEqual(['new.pdf']);
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(mocks.abort).toHaveBeenCalledOnce();
    expect(mocks.uploadParams[0].signal?.aborted).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('uses the native FileReader to prepare and upload an image once', async () => {
    vi.stubGlobal('FileReader', dom.window.FileReader);
    await render();
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['image'], 'image.png', { type: 'image/png' })]
      })
    );
    expect(form.getValues('files')[0].icon).toBe('data:image/png;base64,aW1hZ2U=');
    await act(async () => Promise.all([result.uploadFiles(), result.uploadFiles()]));
    expect(mocks.presign).toHaveBeenCalledOnce();
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(form.getValues('files')[0].url).toBe('https://preview');
  });

  it('cleans up the selection batch if reading one preview fails', async () => {
    await render();
    let selected: Promise<unknown> = Promise.resolve();
    await act(async () => {
      selected = result.onSelectFile({
        files: ['bad.png', 'pending.png'].map(
          (name) => new dom.window.File(['image'], name, { type: 'image/png' })
        )
      });
    });
    const error = new Error('cannot read image');
    await act(async () => {
      readers[0].error = error;
      readers[0].onerror?.();
      await expect(selected).rejects.toBe(error);
    });
    expect(readers[1].abort).toHaveBeenCalledOnce();
    expect(form.getValues('files')).toEqual([]);
    expect(mocks.presign).not.toHaveBeenCalled();
  });

  it('removes queued and completed files by upload ID and releases their selection slots', async () => {
    await render();
    const files = Array.from(
      { length: 11 },
      (_, index) => new dom.window.File(['text'], `${index}.pdf`, { type: 'application/pdf' })
    );
    await act(async () => result.onSelectFile({ files }));
    expect(form.getValues('files')).toHaveLength(10);
    await act(async () => result.onSelectFile({ files: [files[10]] }));
    expect(form.getValues('files')).toHaveLength(10);

    const queuedId = form.getValues('files')[0].uploadId!;
    await act(async () => result.cancelUploadFile(queuedId));
    expect(form.getValues('files')).toHaveLength(9);
    await act(async () => result.onSelectFile({ files: [files[10]] }));
    expect(form.getValues('files')).toHaveLength(10);
    await act(async () => result.uploadFiles());
    const completedId = form.getValues('files')[0].uploadId!;
    await act(async () => result.cancelUploadFile(completedId));
    await act(async () => result.cancelUploadFile('missing-upload'));
    expect(form.getValues('files')).toHaveLength(9);
    expect(form.getValues('files').some((file) => file.uploadId === completedId)).toBe(false);
  });

  it('removes a failed upload from the live form and reports the error', async () => {
    await render();
    await act(async () =>
      result.onSelectFile({
        files: [new dom.window.File(['text'], 'failed.pdf', { type: 'application/pdf' })]
      })
    );
    mocks.upload.mockRejectedValueOnce(new Error('cannot upload file'));
    await act(async () => result.uploadFiles());
    expect(form.getValues('files')).toEqual([]);
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it('does not register uploads for empty, Office lock or oversized files', async () => {
    await render();
    expect(await result.onSelectFile({ files: [] })).toEqual([]);
    await act(async () =>
      result.onSelectFile({
        files: [
          new dom.window.File([], 'empty.pdf', { type: 'application/pdf' }),
          new dom.window.File(['lock'], '~$draft.docx')
        ]
      })
    );
    const oversized = new dom.window.File(['text'], 'large.pdf', { type: 'application/pdf' });
    Object.defineProperty(oversized, 'size', { value: 501 * 1024 * 1024 });
    await act(async () => result.onSelectFile({ files: [oversized] }));
    await act(async () => result.uploadFiles());
    expect(form.getValues('files')).toEqual([]);
    expect(mocks.presign).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledTimes(3);
  });

  it('omits file input accept attribute for skillEdit while preserving allowlist accept for app', async () => {
    await render({
      sourceType: ChatSourceTypeEnum.app,
      renderFileInput: true
    });
    const appInput = document.querySelector('input[type="file"]');
    expect(appInput?.getAttribute('accept')).toContain('.pdf');
    expect(appInput?.getAttribute('accept')).toContain('.png');

    await render({
      sourceType: ChatSourceTypeEnum.skillEdit,
      renderFileInput: true
    });
    const skillInput = document.querySelector('input[type="file"]');
    expect(skillInput?.getAttribute('accept')).toBeNull();
  });

  it('enforces WorkflowRuntimeContext fileUploadLimits over system config and exposes them in tooltip label', async () => {
    await render({
      fileUploadLimits: { maxUploadFileSize: 20, maxUploadFileCount: 2 }
    });

    expect(result.selectFileLabel).toContain('chat:select_file');
    expect(result.selectFileLabel).toContain('file:upload_file_limit_tip');

    const oversizedForTeam = new dom.window.File(['text'], 'plan.pdf', { type: 'application/pdf' });
    Object.defineProperty(oversizedForTeam, 'size', { value: 21 * 1024 * 1024 });
    await act(async () => result.onSelectFile({ files: [oversizedForTeam] }));

    expect(form.getValues('files')).toEqual([]);
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it('removes normalized historical attachments even after useFieldArray rewrites id and sorts previews', async () => {
    const historicalImage: UserInputFileItemType = {
      id: 'https://example.com/photo.png',
      type: 'image',
      name: 'photo.png',
      icon: 'https://example.com/photo.png',
      url: 'https://example.com/photo.png',
      key: 'chat/photo.png',
      status: 1
    };
    const historicalAudio: UserInputFileItemType = {
      id: 'https://example.com/audio.mp3',
      uploadId: '',
      type: 'file',
      name: 'audio.mp3',
      icon: 'file/fill/audio',
      url: 'https://example.com/audio.mp3',
      key: 'chat/audio.mp3',
      status: 1
    };

    await render({
      defaultFiles: [historicalImage, historicalAudio].map(ensureFileUploadId)
    });

    // sortFileList puts non-image files before images, while useFieldArray rewrites `.id`.
    expect(result.fileList.map((file) => file.name)).toEqual(['audio.mp3', 'photo.png']);
    expect(getFileUploadId(result.fileList[0])).not.toBe(result.fileList[0].id);

    await act(async () => result.cancelUploadFile(getFileUploadId(result.fileList[0])));
    expect(form.getValues('files').map((file) => file.name)).toEqual(['photo.png']);
    expect(result.fileList.map((file) => file.name)).toEqual(['photo.png']);

    await act(async () => result.cancelUploadFile(getFileUploadId(result.fileList[0])));
    expect(form.getValues('files')).toEqual([]);
    expect(result.fileList).toEqual([]);
  });

  it('preserves a duplicate normalized historical attachment when canceling the first item twice before re-render', async () => {
    const duplicateBase: UserInputFileItemType = {
      id: 'https://example.com/same.pdf',
      type: 'file',
      name: 'same.pdf',
      icon: 'file/fill/pdf',
      url: 'https://example.com/same.pdf',
      key: 'chat/same.pdf',
      status: 1
    };

    await render({
      defaultFiles: [duplicateBase, { ...duplicateBase, uploadId: '' }].map(ensureFileUploadId)
    });

    const [firstUploadId, secondUploadId] = result.fileList.map(getFileUploadId);
    expect(firstUploadId).not.toBe(secondUploadId);

    await act(async () => {
      result.cancelUploadFile(firstUploadId);
      result.cancelUploadFile(firstUploadId);
    });

    expect(form.getValues('files')).toHaveLength(1);
    expect(getFileUploadId(form.getValues('files')[0])).toBe(secondUploadId);
  });

  it('does not remove another file when canceling the same uploadId twice before re-render', async () => {
    await render();
    await act(async () =>
      result.onSelectFile({
        files: [
          new dom.window.File(['a'], 'first.pdf', { type: 'application/pdf' }),
          new dom.window.File(['b'], 'second.pdf', { type: 'application/pdf' })
        ]
      })
    );
    const firstUploadId = getFileUploadId(result.fileList[0]);

    await act(async () => {
      result.cancelUploadFile(firstUploadId);
      result.cancelUploadFile(firstUploadId);
    });

    expect(form.getValues('files').map((file) => file.name)).toEqual(['second.pdf']);
  });
});
