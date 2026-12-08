import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FieldArrayWithId } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatBoxInputFormType,
  ChatBoxInputType,
  UserInputFileItemType
} from '@/components/core/chat/ChatContainer/ChatBox/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

type FilePreviewMockProps = {
  fileList: FieldArrayWithId<ChatBoxInputFormType, 'files', 'id'>[];
  onRemoveFile?: (file: FieldArrayWithId<ChatBoxInputFormType, 'files', 'id'>) => void;
};

const mocks = vi.hoisted(() => ({
  latestPreviewProps: null as FilePreviewMockProps | null,
  toast: vi.fn()
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  Flex: ({ children, onClick }: { children?: React.ReactNode; onClick?: (e: any) => void }) =>
    React.createElement('div', { onClick }, children),
  Button: ({
    children,
    onClick,
    isDisabled
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    isDisabled?: boolean;
  }) => React.createElement('button', { type: 'button', onClick, disabled: isDisabled }, children),
  Textarea: React.forwardRef<any, any>(function MockTextarea({ value, onChange, onKeyDown }, ref) {
    React.useImperativeHandle(
      ref,
      () => ({
        value: value ?? '',
        focus: vi.fn(),
        selectionStart: 0,
        selectionEnd: 0
      }),
      [value]
    );
    return React.createElement('textarea', { value, onChange, onKeyDown });
  })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => React.createElement('span')
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ runAsync: vi.fn(), loading: false })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { tmbId: 'member-a' } }, teamPlanStatus: null })
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    feConfigs: { limit: { uploadFileMaxAmount: 10, uploadFileMaxSize: 500 } }
  })
}));
vi.mock('@/web/common/file/api', () => ({
  getUploadChatFilePresignedUrl: vi.fn(),
  getUploadDraftChatFilePresignedUrl: vi.fn()
}));
vi.mock('@/components/core/chat/ChatContainer/components/FilePreview', () => ({
  default: (props: FilePreviewMockProps) => {
    mocks.latestPreviewProps = props;
    return React.createElement('div', { 'data-testid': 'file-preview' });
  }
}));

import { ChatBoxContext } from '@/components/core/chat/ChatContainer/ChatBox/Provider';
import { WorkflowRuntimeContextProvider } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import HumanChatBubbleEditForm from '@/components/core/chat/ChatContainer/ChatBox/components/HumanChatBubble/EditForm';

describe('HumanChatBubbleEditForm', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    mocks.latestPreviewProps = null;
    mocks.toast.mockReset();
    dom = new JSDOM('<div id="root"></div>', { url: 'https://fastgpt.example' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.getElementById('root')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });

  const renderEditForm = async ({
    defaultFiles,
    onSubmit = vi.fn<(input: ChatBoxInputType) => void>()
  }: {
    defaultFiles: UserInputFileItemType[];
    onSubmit?: ReturnType<typeof vi.fn<(input: ChatBoxInputType) => void>>;
  }) => {
    const RuntimeProvider = WorkflowRuntimeContextProvider as React.ComponentType<
      Omit<React.ComponentProps<typeof WorkflowRuntimeContextProvider>, 'children'>
    >;
    const ChatBoxProvider = ChatBoxContext.Provider as React.ComponentType<
      Omit<React.ComponentProps<typeof ChatBoxContext.Provider>, 'children'>
    >;
    await act(async () => {
      root.render(
        React.createElement(
          RuntimeProvider,
          {
            sourceTarget: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' },
            chatId: 'chat-1',
            fileUploadMode: 'runtime'
          },
          React.createElement(
            ChatBoxProvider,
            {
              value: {
                fileSelectConfig: {
                  canSelectFile: true,
                  canSelectImg: true,
                  canSelectVideo: false,
                  canSelectAudio: true,
                  canSelectCustomFileExtension: false,
                  customFileExtensionList: []
                }
              } as any
            },
            React.createElement(HumanChatBubbleEditForm, {
              defaultValue: 'edited message',
              defaultFiles,
              onCancel: vi.fn(),
              onSubmit
            })
          )
        )
      );
    });
    return { onSubmit };
  };

  it('assigns unique uploadIds to duplicate historical attachments and keeps the second item on repeated cancel before re-render', async () => {
    const duplicateDoc: UserInputFileItemType = {
      id: 'https://example.com/report.pdf',
      type: 'file',
      name: 'report.pdf',
      icon: 'file/fill/pdf',
      url: 'https://example.com/report.pdf',
      key: 'chat/report.pdf',
      status: 1
    };
    const historicalImage: UserInputFileItemType = {
      id: 'https://example.com/photo.png',
      type: 'image',
      name: 'photo.png',
      icon: 'https://example.com/photo.png',
      url: 'https://example.com/photo.png',
      key: 'chat/photo.png',
      status: 1
    };

    const { onSubmit } = await renderEditForm({
      defaultFiles: [historicalImage, duplicateDoc, { ...duplicateDoc, uploadId: '' }]
    });

    const initialFiles = mocks.latestPreviewProps?.fileList ?? [];
    expect(initialFiles.map((file) => file.name)).toEqual([
      'report.pdf',
      'report.pdf',
      'photo.png'
    ]);
    expect(initialFiles[0].uploadId).toBeTruthy();
    expect(initialFiles[1].uploadId).toBeTruthy();
    expect(initialFiles[0].uploadId).not.toBe(initialFiles[1].uploadId);

    // Click remove on the first historical attachment twice before React re-renders.
    const firstFile = initialFiles[0];
    await act(async () => {
      mocks.latestPreviewProps?.onRemoveFile?.(firstFile);
      mocks.latestPreviewProps?.onRemoveFile?.(firstFile);
    });

    const remainingFiles = mocks.latestPreviewProps?.fileList ?? [];
    expect(remainingFiles.map((file) => file.name)).toEqual(['report.pdf', 'photo.png']);
    expect(remainingFiles[0].uploadId).toBe(initialFiles[1].uploadId);

    const updateButton = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'common:Update'
    );
    await act(async () => {
      updateButton?.click();
    });

    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0].files?.map((file) => file.name)).toEqual([
      'report.pdf',
      'photo.png'
    ]);
  });
});
