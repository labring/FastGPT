import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { chats2GPTMessages, runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  getAIChatFileContextConfig,
  getInputFiles as getInputFilesWithoutContext
} from '../../../../../core/workflow/dispatch/ai/chat';
import { rewriteChatMessagesWithFileContext } from '../../../../../core/chat/fileContext';
import { runWithTestWorkflowContext as runWithContext } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { loadRequestMessages } from '../../../../../core/ai/llm/utils';
import { serviceEnv } from '../../../../../env';
import { axios } from '../../../../../common/api/axios';
import { createTestWorkflowFileContext, runInTestWorkflowContext } from '../context/fixtures';

const getInputFiles: typeof getInputFilesWithoutContext = (props) =>
  runInTestWorkflowContext(() => getInputFilesWithoutContext(props));

const createHumanMessage = ({
  text,
  fileUrl
}: {
  text?: string;
  fileUrl?: string;
}): ChatItemMiniType => ({
  obj: ChatRoleEnum.Human,
  value: [
    ...(text
      ? [
          {
            text: {
              content: text
            }
          }
        ]
      : []),
    ...(fileUrl
      ? [
          {
            file: {
              type: ChatFileTypeEnum.file,
              name: fileUrl.split('/').pop() || 'file.pdf',
              url: fileUrl
            }
          }
        ]
      : [])
  ]
});

describe('getAIChatFileContextConfig', () => {
  it('未绑定文件链接输入时清空当前文件并禁用历史文件解析', () => {
    const result = getAIChatFileContextConfig({
      inputs: [
        {
          key: NodeInputKeyEnum.fileUrlList,
          value: ''
        } as any
      ],
      rawFileLinks: ['/current.pdf']
    });

    expect(result).toEqual({
      fileLinks: undefined,
      parseHistoryFiles: false
    });
  });

  it('绑定文件链接输入时保留当前文件并允许历史文件解析', () => {
    const result = getAIChatFileContextConfig({
      inputs: [
        {
          key: NodeInputKeyEnum.fileUrlList,
          value: '{{workflowStart.fileUrlList}}'
        } as any
      ],
      rawFileLinks: ['/current.pdf']
    });

    expect(result).toEqual({
      fileLinks: ['/current.pdf'],
      parseHistoryFiles: true
    });
  });
});

describe('getInputFiles', () => {
  it('保留显式音频类型，无后缀 URL 按显示名称补充 format', async () => {
    const url = 'https://files.example.com/opaque-short-token';
    let userFiles = [] as Awaited<ReturnType<typeof getInputFiles>>;

    await runWithContext(
      {
        checkIsStopping: () => false,
        fileContext: {
          ...(await createTestWorkflowFileContext()),
          limits: { maxFileAmount: 20, maxBytesPerFile: 1024 },
          getIdentity: (target: string) => (target === url ? 'chat:meeting.mp3' : undefined),
          resolveChatFile: (target: string) =>
            target === url
              ? {
                  type: ChatFileTypeEnum.audio,
                  name: 'meeting.mp3',
                  url,
                  key: 'chat/meeting.mp3'
                }
              : undefined
        } as any,
        mcpClientMemory: {}
      },
      async () => {
        userFiles = await getInputFiles({ fileLinks: [url] });
      }
    );

    expect(userFiles).toEqual([
      {
        type: ChatFileTypeEnum.audio,
        name: 'meeting.mp3',
        url,
        key: 'chat/meeting.mp3'
      }
    ]);

    const messages = chats2GPTMessages({
      messages: [
        {
          obj: ChatRoleEnum.Human,
          value: runtimePrompt2ChatsValue({ files: userFiles })
        }
      ],
      reserveId: true
    });
    const previousMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
    (serviceEnv as any).MULTIPLE_DATA_TO_BASE64 = false;
    const requestMessages = await loadRequestMessages({ messages, useAudio: true }).finally(() => {
      (serviceEnv as any).MULTIPLE_DATA_TO_BASE64 = previousMultipleDataToBase64;
    });

    expect(requestMessages[0]?.content).toEqual([
      {
        type: 'text',
        text: '[Attached audio: meeting.mp3]'
      },
      {
        type: 'input_audio',
        input_audio: {
          data: url,
          format: 'mp3'
        }
      }
    ]);
  });

  it('classifies extensionless image URL as image via probe and adapts to image_url', async () => {
    const url = 'https://external-service.com/get-image?id=999';
    const headSpy = vi.spyOn(axios, 'head').mockResolvedValueOnce({
      headers: { 'content-type': 'image/jpeg' }
    } as any);

    const userFiles = await getInputFiles({ fileLinks: [url] });

    expect(userFiles).toEqual([
      {
        type: ChatFileTypeEnum.image,
        name: url,
        filename: 'get-image.jpg',
        url
      }
    ]);

    const messages = chats2GPTMessages({
      messages: [
        {
          obj: ChatRoleEnum.Human,
          value: runtimePrompt2ChatsValue({ files: userFiles })
        }
      ],
      reserveId: true
    });

    expect(messages[0]?.content).toEqual([
      {
        type: 'image_url',
        image_url: {
          url
        }
      }
    ]);

    headSpy.mockRestore();
  });
});

describe('rewriteChatMessagesWithFileContext', () => {
  const parseFileFn = vi.fn(async (urls: string[]) =>
    urls.map((url) => ({
      name: url.split('/').pop() || 'file.pdf',
      url,
      content: `${url} content`
    }))
  );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('禁用历史文件解析时只解析当前轮 Human 文件', async () => {
    const result = await rewriteChatMessagesWithFileContext({
      messages: [
        createHumanMessage({
          text: '历史问题',
          fileUrl: '/history.pdf'
        }),
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              text: {
                content: '历史回答'
              }
            }
          ]
        },
        createHumanMessage({
          text: '继续回答',
          fileUrl: '/current.pdf'
        })
      ],
      parseHistoryFiles: false,
      maxFiles: 20,
      parseFileFn
    });

    expect(parseFileFn).toHaveBeenCalledTimes(1);
    expect(parseFileFn).toHaveBeenCalledWith(['/current.pdf']);

    const historyText = result[0].value.find((item) => item.text)?.text?.content;
    const currentText = result[2].value.find((item) => item.text)?.text?.content;

    expect(historyText).toBe('历史问题');
    expect(result[0].value.some((item) => 'file' in item)).toBe(false);
    expect(currentText).toContain('/current.pdf content');
    expect(currentText).not.toContain('/history.pdf content');
  });

  it('启用历史文件解析时会解析历史和当前轮 Human 文件', async () => {
    const result = await rewriteChatMessagesWithFileContext({
      messages: [
        createHumanMessage({
          text: '历史问题',
          fileUrl: '/history.pdf'
        }),
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              text: {
                content: '历史回答'
              }
            }
          ]
        },
        createHumanMessage({
          text: '继续回答',
          fileUrl: '/current.pdf'
        })
      ],
      parseHistoryFiles: true,
      maxFiles: 20,
      parseFileFn
    });

    expect(parseFileFn).toHaveBeenCalledTimes(1);
    expect(parseFileFn).toHaveBeenCalledWith(['/history.pdf', '/current.pdf']);

    const historyText = result[0].value.find((item) => item.text)?.text?.content;
    const currentText = result[2].value.find((item) => item.text)?.text?.content;

    expect(historyText).toContain('/history.pdf content');
    expect(currentText).toContain('/current.pdf content');
  });

  it('历史和当前轮引用相同文件时只解析一次并回填到两条消息', async () => {
    const result = await rewriteChatMessagesWithFileContext({
      messages: [
        createHumanMessage({
          text: '历史问题',
          fileUrl: '/shared.pdf'
        }),
        createHumanMessage({
          text: '继续回答',
          fileUrl: '/shared.pdf'
        })
      ],
      parseHistoryFiles: true,
      maxFiles: 20,
      parseFileFn
    });

    expect(parseFileFn).toHaveBeenCalledTimes(1);
    expect(parseFileFn).toHaveBeenCalledWith(['/shared.pdf']);
    expect(result[0].value.find((item) => item.text)?.text?.content).toContain(
      '/shared.pdf content'
    );
    expect(result[1].value.find((item) => item.text)?.text?.content).toContain(
      '/shared.pdf content'
    );
  });
});
