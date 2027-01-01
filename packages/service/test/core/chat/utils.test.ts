import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { createChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import type { HistoricalChatItemType } from '@fastgpt/global/core/chat/type';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  addPreviewUrlToChatItems,
  presignVariablesFileUrls
} from '@fastgpt/service/core/chat/utils';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { s3DownloadAliasService } from '@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService';

const { mockCreateGetChatFileURL, mockCreateChatFilePreviewUrlGetter } = vi.hoisted(() => {
  const mockCreateGetChatFileURL = vi.fn();
  const mockCreateChatFilePreviewUrlGetter = vi.fn(
    (options?: { expiredHours?: number }) => async (key: string, filename?: string) => {
      const { url } = await mockCreateGetChatFileURL({
        key,
        external: true,
        ...(filename ? { filename } : {}),
        ...options
      });
      return url;
    }
  );
  return { mockCreateGetChatFileURL, mockCreateChatFilePreviewUrlGetter };
});

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    createGetChatFileURL: mockCreateGetChatFileURL
  }),
  createChatFilePreviewUrlGetter: (options?: { expiredHours?: number }) =>
    mockCreateChatFilePreviewUrlGetter(options)
}));

describe('presignVariablesFileUrls', () => {
  beforeEach(() => {
    mockCreateGetChatFileURL.mockReset();
  });

  it('为全局变量文件补预览 url，并保留已有 type', async () => {
    mockCreateGetChatFileURL.mockResolvedValueOnce({
      url: 'https://preview.example.com/image.png'
    });

    const variables = {
      imageFiles: [
        {
          key: 'chat/files/image.png',
          name: 'image.png',
          type: ChatFileTypeEnum.image
        }
      ]
    };

    const result = await presignVariablesFileUrls({
      variables,
      variableConfig: [
        {
          key: 'imageFiles',
          label: '图片',
          description: '',
          type: VariableInputEnum.file,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }
      ]
    });

    expect(result?.imageFiles).toEqual([
      {
        key: 'chat/files/image.png',
        name: 'image.png',
        type: ChatFileTypeEnum.image,
        url: 'https://preview.example.com/image.png'
      }
    ]);
    expect(variables.imageFiles[0]).not.toHaveProperty('url');
    expect(mockCreateGetChatFileURL).toHaveBeenCalledWith({
      key: 'chat/files/image.png',
      filename: 'image.png',
      external: true
    });
  });

  it('没有 S3 key 的文件值不请求预览 url，并保留已有 type', async () => {
    const result = await presignVariablesFileUrls({
      variables: {
        files: [
          {
            url: 'https://example.com/doc.pdf',
            name: 'doc.pdf',
            type: ChatFileTypeEnum.file
          }
        ]
      },
      variableConfig: [
        {
          key: 'files',
          label: '文件',
          description: '',
          type: VariableInputEnum.file,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }
      ]
    });

    expect(result?.files).toEqual([
      {
        url: 'https://example.com/doc.pdf',
        name: 'doc.pdf',
        type: ChatFileTypeEnum.file
      }
    ]);
    expect(mockCreateGetChatFileURL).not.toHaveBeenCalled();
  });

  it('保留全局变量文件已有 type，不用文件名推断覆盖', async () => {
    mockCreateGetChatFileURL.mockResolvedValueOnce({
      url: 'https://preview.example.com/photo.png'
    });

    const result = await presignVariablesFileUrls({
      variables: {
        files: [
          {
            key: 'chat/files/photo.png',
            name: 'photo.png',
            type: ChatFileTypeEnum.file
          }
        ]
      },
      variableConfig: [
        {
          key: 'files',
          label: '文件',
          description: '',
          type: VariableInputEnum.file,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }
      ]
    });

    expect(result?.files).toEqual([
      {
        key: 'chat/files/photo.png',
        name: 'photo.png',
        type: ChatFileTypeEnum.file,
        url: 'https://preview.example.com/photo.png'
      }
    ]);
  });

  it('只重建文件变量，保留非文件变量引用，避免深拷贝大对象', async () => {
    const payload = {
      nested: {
        items: Array.from({ length: 10 }, (_, index) => ({ index }))
      }
    };
    const variables = {
      payload,
      files: [
        {
          url: 'https://example.com/doc.pdf',
          name: 'doc.pdf'
        }
      ]
    };

    const result = await presignVariablesFileUrls({
      variables,
      variableConfig: [
        {
          key: 'files',
          label: '文件',
          description: '',
          type: VariableInputEnum.file,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }
      ]
    });

    expect(result).not.toBe(variables);
    expect(result?.payload).toBe(payload);
    expect(result?.files).not.toBe(variables.files);
    expect(variables.files[0]).not.toHaveProperty('type');
  });

  it('历史文件变量已过期时保留原元数据不阻断初始化，系统异常继续抛出', async () => {
    mockCreateGetChatFileURL.mockRejectedValueOnce(createChatFileExpiredError());
    const variableConfig = [
      {
        key: 'files',
        label: '文件',
        description: '',
        type: VariableInputEnum.file,
        valueType: WorkflowIOValueTypeEnum.arrayString
      }
    ];
    const expiredFile = {
      key: 'chat/files/expired.pdf',
      name: 'expired.pdf',
      type: ChatFileTypeEnum.document
    };

    const result = await presignVariablesFileUrls({
      variables: { files: [expiredFile] },
      variableConfig
    });
    expect(result?.files).toEqual([expiredFile]);

    const systemError = new Error('S3 signer unavailable');
    mockCreateGetChatFileURL.mockRejectedValueOnce(systemError);
    await expect(
      presignVariablesFileUrls({
        variables: { files: [expiredFile] },
        variableConfig
      })
    ).rejects.toBe(systemError);
  });
});

describe('addPreviewUrlToChatItems', () => {
  beforeEach(() => {
    mockCreateGetChatFileURL.mockReset();
  });

  it('兼容缺少 params 的历史 interactive 数据，不阻断历史加载', async () => {
    const histories = [
      {
        obj: 'AI',
        value: [
          {
            interactive: {
              type: 'userInput'
            }
          }
        ]
      }
    ];

    await expect(
      addPreviewUrlToChatItems({ histories: histories as any, type: 'chatFlow' })
    ).resolves.toEqual(histories);
    expect(mockCreateGetChatFileURL).not.toHaveBeenCalled();
  });

  it('为历史 interactive fileSelect 值补预览 url 和 type', async () => {
    mockCreateGetChatFileURL.mockResolvedValueOnce({
      url: 'https://preview.example.com/image.png'
    });

    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userInput',
              interruptId: 'interrupt-1',
              status: 'submitted',
              params: {
                description: '',
                inputForm: [
                  {
                    key: 'upload',
                    label: 'upload',
                    required: false,
                    type: FlowNodeInputTypeEnum.fileSelect,
                    value: [
                      {
                        key: 'chat/files/image.png',
                        name: 'image.png',
                        type: ChatFileTypeEnum.image
                      }
                    ]
                  }
                ]
              }
            }
          }
        ]
      }
    ];

    const originalHistories = structuredClone(histories);
    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'chatFlow'
    });

    const aiItem = result[0];
    expect(aiItem.obj).toBe(ChatRoleEnum.AI);
    if (aiItem.obj === ChatRoleEnum.AI) {
      const interactive = aiItem.value[0]?.interactive;
      expect(interactive?.type).toBe('userInput');
      if (interactive?.type === 'userInput') {
        expect(interactive.params.inputForm[0]?.value).toEqual([
          {
            key: 'chat/files/image.png',
            name: 'image.png',
            type: ChatFileTypeEnum.image,
            url: 'https://preview.example.com/image.png'
          }
        ]);
      }
    }
    expect(mockCreateGetChatFileURL).toHaveBeenCalledWith({
      key: 'chat/files/image.png',
      filename: 'image.png',
      external: true
    });
    expect(histories).toEqual(originalHistories);
  });

  it('清理无法重新签发的历史 interactive fileSelect 文件', async () => {
    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userInput',
              interruptId: 'interrupt-2',
              status: 'submitted',
              params: {
                description: '',
                inputForm: [
                  {
                    key: 'upload',
                    label: 'upload',
                    required: false,
                    type: FlowNodeInputTypeEnum.fileSelect,
                    value: [
                      {
                        key: 'chat/files/unavailable.png',
                        name: 'unavailable.png',
                        type: ChatFileTypeEnum.image,
                        url: 'https://old.example.com/unavailable.png'
                      }
                    ]
                  }
                ]
              }
            }
          }
        ]
      }
    ];

    const originalHistories = structuredClone(histories);
    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'chatFlow',
      getPreviewUrl: async () => undefined
    });

    const aiItem = result[0];
    expect(aiItem.obj).toBe(ChatRoleEnum.AI);
    if (aiItem.obj === ChatRoleEnum.AI) {
      const interactive = aiItem.value[0]?.interactive;
      expect(interactive?.type).toBe('userInput');
      if (interactive?.type === 'userInput') {
        expect(interactive.params.inputForm[0]?.value).toEqual([]);
      }
    }
    expect(histories).toEqual(originalHistories);
  });

  it('为 workflowTool 历史输入中的 fileSelect 值补预览 url', async () => {
    mockCreateGetChatFileURL.mockResolvedValueOnce({
      url: 'https://preview.example.com/doc.pdf'
    });

    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: JSON.stringify([
                {
                  renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
                  value: [
                    {
                      key: 'chat/files/doc.pdf',
                      name: 'doc.pdf',
                      type: ChatFileTypeEnum.file
                    }
                  ]
                }
              ])
            }
          }
        ]
      }
    ];

    const originalHistories = structuredClone(histories);
    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'workflowTool'
    });

    const humanItem = result[0];
    expect(humanItem.obj).toBe(ChatRoleEnum.Human);
    if (humanItem.obj === ChatRoleEnum.Human) {
      expect(JSON.parse(humanItem.value[0]?.text?.content ?? '')).toEqual([
        {
          renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
          value: [
            {
              key: 'chat/files/doc.pdf',
              name: 'doc.pdf',
              type: ChatFileTypeEnum.file,
              url: 'https://preview.example.com/doc.pdf'
            }
          ]
        }
      ]);
    }
    expect(mockCreateGetChatFileURL).toHaveBeenCalledWith({
      key: 'chat/files/doc.pdf',
      filename: 'doc.pdf',
      external: true
    });
    expect(histories).toEqual(originalHistories);
  });

  it('清理 workflowTool 历史中无法重新签发的 fileSelect 文件', async () => {
    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: JSON.stringify([
                {
                  renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
                  value: [
                    {
                      key: 'chat/files/unavailable.pdf',
                      name: 'unavailable.pdf',
                      type: ChatFileTypeEnum.file,
                      url: 'https://old.example.com/unavailable.pdf'
                    }
                  ]
                }
              ])
            }
          }
        ]
      }
    ];

    const originalHistories = structuredClone(histories);
    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'workflowTool',
      getPreviewUrl: async () => undefined
    });

    const humanItem = result[0];
    expect(humanItem.obj).toBe(ChatRoleEnum.Human);
    if (humanItem.obj === ChatRoleEnum.Human) {
      expect(JSON.parse(humanItem.value[0]?.text?.content ?? '')).toEqual([
        {
          renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
          value: []
        }
      ]);
    }
    expect(histories).toEqual(originalHistories);
  });

  it('不会吞掉历史文件 signer 的系统异常', async () => {
    const histories = [
      {
        obj: 'Human',
        value: [
          {
            text: {
              content: JSON.stringify([
                {
                  renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
                  value: [{ key: 'chat/files/report.pdf', name: 'report.pdf' }]
                }
              ])
            }
          }
        ]
      }
    ];
    const systemError = new Error('S3 signer unavailable');

    await expect(
      addPreviewUrlToChatItems({
        histories: histories as any,
        type: 'workflowTool',
        getPreviewUrl: async () => {
          throw systemError;
        }
      })
    ).rejects.toBe(systemError);
  });

  it('忽略历史消息中已过期文件的 chatFileExpired 错误，避免阻断历史加载', async () => {
    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            inputContext: {
              content: [
                {
                  type: 'image_url',
                  key: 'chat/app/app-1/u-1/c-1/file/expired.png',
                  image_url: { url: 'https://old.example.com/expired.png' }
                },
                { type: 'text', text: 'hello' }
              ]
            },
            text: { content: 'world' }
          }
        ]
      }
    ];

    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'chatFlow',
      getPreviewUrl: async () => {
        throw createChatFileExpiredError();
      }
    });

    const aiItem = result[0];
    expect(aiItem.obj).toBe(ChatRoleEnum.AI);
    if (aiItem.obj === ChatRoleEnum.AI) {
      expect(aiItem.value[0]?.inputContext).toEqual({
        content: [{ type: 'text', text: 'hello' }]
      });
    }
  });

  it('刷新 AI.inputContext.content 中带 S3 key 的媒体短链，并与 Human.file 复用签发结果', async () => {
    const getPreviewUrl = vi.fn(async (key: string) => {
      if (key === 'chat/app/app-1/u-1/c-1/deleted.png') return undefined;
      return `https://fresh.example.com/${key}`;
    });

    const histories: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.image,
              name: '',
              key: 'chat/app/app-1/u-1/c-1/chart.png',
              url: 'https://old.example.com/expired.png'
            }
          },
          { text: { content: 'describe chart' } }
        ]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            inputContext: {
              content: [
                {
                  type: 'image_url',
                  key: 'chat/app/app-1/u-1/c-1/chart.png',
                  image_url: { url: 'https://old.example.com/expired.png', detail: 'high' }
                },
                {
                  type: 'file_url',
                  key: 'chat/app/app-1/u-1/c-1/report.pdf',
                  name: 'report.pdf',
                  url: 'https://old.example.com/expired.pdf',
                  fileType: ChatFileTypeEnum.file
                },
                {
                  type: 'image_url',
                  key: 'chat/app/app-1/u-1/c-1/deleted.png',
                  image_url: { url: 'https://old.example.com/deleted.png' }
                },
                {
                  type: 'image_url',
                  image_url: { url: 'https://external.example.com/keep.png' }
                },
                { type: 'text', text: '<system-reminder>ctx</system-reminder>\ndescribe chart' }
              ]
            },
            text: { content: 'It is a bar chart.' }
          }
        ]
      }
    ];

    const originalHistories = structuredClone(histories);
    const result = await addPreviewUrlToChatItems({
      histories,
      type: 'chatFlow',
      getPreviewUrl
    });

    const refreshedHuman = result[0];
    const refreshedAi = result[1];
    expect(refreshedHuman.obj).toBe(ChatRoleEnum.Human);
    expect(refreshedAi.obj).toBe(ChatRoleEnum.AI);
    if (refreshedHuman.obj === ChatRoleEnum.Human) {
      expect(refreshedHuman.value[0]?.file?.url).toBe(
        'https://fresh.example.com/chat/app/app-1/u-1/c-1/chart.png'
      );
    }
    if (refreshedAi.obj === ChatRoleEnum.AI) {
      expect(refreshedAi.value[0]?.inputContext).toEqual({
        content: [
          {
            type: 'image_url',
            key: 'chat/app/app-1/u-1/c-1/chart.png',
            image_url: {
              url: 'https://fresh.example.com/chat/app/app-1/u-1/c-1/chart.png',
              detail: 'high'
            }
          },
          {
            type: 'file_url',
            key: 'chat/app/app-1/u-1/c-1/report.pdf',
            name: 'report.pdf',
            url: 'https://fresh.example.com/chat/app/app-1/u-1/c-1/report.pdf',
            fileType: ChatFileTypeEnum.file
          },
          {
            type: 'image_url',
            image_url: { url: 'https://external.example.com/keep.png' }
          },
          { type: 'text', text: '<system-reminder>ctx</system-reminder>\ndescribe chart' }
        ]
      });
    }
    // 同 key 在 Human.file 与 AI.inputContext 中只签发一次
    expect(
      getPreviewUrl.mock.calls.filter(([key]) => key === 'chat/app/app-1/u-1/c-1/chart.png')
    ).toHaveLength(1);
    expect(histories).toEqual(originalHistories);
  });

  it('带文件名的真实签发路径在 S3 对象缺失时按 key 复用 HEAD 检查、跳过失效历史、保留变量元数据且不写新下载别名', async () => {
    const [
      { S3ChatSource, createChatFilePreviewUrlGetter: actualCreateChatFilePreviewUrlGetter },
      { S3BaseBucket }
    ] = await Promise.all([
      vi.importActual<typeof import('@fastgpt/service/common/s3/sources/chat')>(
        '@fastgpt/service/common/s3/sources/chat'
      ),
      vi.importActual<typeof import('@fastgpt/service/common/s3/buckets/base')>(
        '@fastgpt/service/common/s3/buckets/base'
      )
    ]);

    const expiredKey = 'chat/app/app-1/u-1/c-1/file/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf';
    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const notFoundError = Object.assign(new Error('UnknownError'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 }
    });
    const headSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockRejectedValue(notFoundError);
    const createAliasManySpy = vi.spyOn(s3DownloadAliasService, 'createMany');

    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    chatSource.createExternalUrl = S3BaseBucket.prototype.createExternalUrl.bind(chatSource);
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    mockCreateChatFilePreviewUrlGetter.mockImplementation(actualCreateChatFilePreviewUrlGetter);

    try {
      // 1. 刷新历史记录：Human.file 带 report.pdf 且 AI.inputContext 同 key 不带文件名 -> 仅 1 次 HEAD、0 条新别名、历史可正常加载。
      const histories: HistoricalChatItemType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'report.pdf',
                key: expiredKey,
                url: ''
              }
            },
            { text: { content: '请总结这份报告' } }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              inputContext: {
                content: [
                  {
                    type: 'file_url',
                    key: expiredKey,
                    url: 'https://old.example.com/expired.pdf',
                    fileType: ChatFileTypeEnum.document
                  },
                  { type: 'text', text: '请总结这份报告' }
                ]
              },
              text: { content: '已收到' }
            }
          ]
        }
      ];

      const refreshedHistories = await addPreviewUrlToChatItems({
        histories,
        type: 'chatFlow'
      });
      expect(refreshedHistories).toEqual([
        {
          obj: ChatRoleEnum.Human,
          value: [{ file: undefined }, { text: { content: '请总结这份报告' } }]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              inputContext: {
                content: [{ type: 'text', text: '请总结这份报告' }]
              },
              text: { content: '已收到' }
            }
          ]
        }
      ]);
      expect(headSpy).toHaveBeenCalledTimes(1);
      expect(createAliasManySpy).not.toHaveBeenCalled();

      // 2. 初始化文件变量：两处引用同一缺失 key 且带 report.pdf -> 仅 1 次 HEAD、0 条新别名、保留原始元数据且不注入 url。
      headSpy.mockClear();
      const variables = {
        docs: [
          {
            key: expiredKey,
            name: 'report.pdf',
            type: ChatFileTypeEnum.file
          },
          {
            key: expiredKey,
            name: 'report.pdf',
            type: ChatFileTypeEnum.file
          }
        ]
      };
      const refreshedVars = await presignVariablesFileUrls({
        variables,
        variableConfig: [
          {
            key: 'docs',
            label: '文档',
            description: '',
            type: VariableInputEnum.file,
            valueType: WorkflowIOValueTypeEnum.arrayString
          }
        ]
      });
      expect(refreshedVars?.docs).toEqual(variables.docs);
      expect(headSpy).toHaveBeenCalledTimes(1);
      expect(createAliasManySpy).not.toHaveBeenCalled();
    } finally {
      headSpy.mockRestore();
      createAliasManySpy.mockRestore();
      global.chatBucket = originalChatBucket;
      mockCreateChatFilePreviewUrlGetter.mockImplementation(
        (options?: { expiredHours?: number }) => async (key: string, filename?: string) => {
          const { url } = await mockCreateGetChatFileURL({
            key,
            external: true,
            ...(filename ? { filename } : {}),
            ...options
          });
          return url;
        }
      );
    }
  });

  it('8 个唯一文件通过批量签名将 s3_download_aliases 聚合查询收敛为 1 次，同时隔离过期文件并覆盖 workflowTool 与变量预签名', async () => {
    const [
      { S3ChatSource, createChatFilePreviewUrlGetter: actualCreateChatFilePreviewUrlGetter },
      { S3BaseBucket }
    ] = await Promise.all([
      vi.importActual<typeof import('@fastgpt/service/common/s3/sources/chat')>(
        '@fastgpt/service/common/s3/sources/chat'
      ),
      vi.importActual<typeof import('@fastgpt/service/common/s3/buckets/base')>(
        '@fastgpt/service/common/s3/buckets/base'
      )
    ]);

    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const notFoundError = Object.assign(new Error('NotFound'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 }
    });
    const keys = Array.from(
      { length: 8 },
      (_, index) => `chat/app/app-1/u-1/c-1/file/${String(index + 1).repeat(32)}.pdf`
    );
    const expiredKey = keys[7]!;

    const headSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockImplementation(async ({ key }) => {
        if (key === expiredKey) {
          throw notFoundError;
        }
        return {
          bucket: S3Buckets.private,
          key,
          contentLength: 128,
          contentType: 'application/pdf',
          metadata: { originFilename: encodeURIComponent(`origin-${key.slice(-8)}`) }
        };
      });
    const findAliasSpy = vi.spyOn(s3DownloadAliasService, 'findByAliasKeysWithServerTime');
    const createAliasManySpy = vi.spyOn(s3DownloadAliasService, 'createMany');

    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    chatSource.createExternalUrl = S3BaseBucket.prototype.createExternalUrl.bind(chatSource);
    chatSource.createExternalUrls = S3BaseBucket.prototype.createExternalUrls.bind(chatSource);
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    mockCreateChatFilePreviewUrlGetter.mockImplementation(actualCreateChatFilePreviewUrlGetter);

    try {
      // 1. chatFlow 历史包含 8 个唯一 S3 文件（含重复引用与 1 个过期文件），分布在 Human.file / AI.inputContext / AI.interactive 中。
      const histories: HistoricalChatItemType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            { file: { type: ChatFileTypeEnum.document, name: 'f0.pdf', key: keys[0]!, url: '' } },
            { file: { type: ChatFileTypeEnum.document, name: 'f1.pdf', key: keys[1]!, url: '' } },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'expired.pdf',
                key: expiredKey,
                url: ''
              }
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              inputContext: {
                content: [
                  {
                    type: 'file_url',
                    key: keys[0]!,
                    name: 'f0.pdf',
                    url: 'https://old/0',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: keys[2]!,
                    name: 'f2.pdf',
                    url: 'https://old/2',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: keys[3]!,
                    name: 'f3.pdf',
                    url: 'https://old/3',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: keys[4]!,
                    name: 'f4.pdf',
                    url: 'https://old/4',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: expiredKey,
                    name: 'expired.pdf',
                    url: 'https://old/7',
                    fileType: ChatFileTypeEnum.document
                  },
                  { type: 'text', text: 'summary' }
                ]
              },
              interactive: {
                type: 'userInput',
                interruptId: 'int-batch',
                status: 'submitted',
                params: {
                  description: '',
                  inputForm: [
                    {
                      key: 'upload',
                      label: 'upload',
                      required: false,
                      type: FlowNodeInputTypeEnum.fileSelect,
                      value: [
                        { type: ChatFileTypeEnum.document, name: 'f5.pdf', key: keys[5]!, url: '' },
                        { type: ChatFileTypeEnum.document, name: 'f6.pdf', key: keys[6]!, url: '' },
                        {
                          type: ChatFileTypeEnum.document,
                          name: 'expired.pdf',
                          key: expiredKey,
                          url: ''
                        }
                      ]
                    }
                  ]
                }
              }
            }
          ]
        }
      ];

      const originalHistories = structuredClone(histories);
      const refreshed = await addPreviewUrlToChatItems({ histories, type: 'chatFlow' });

      expect(histories).toEqual(originalHistories);
      expect(headSpy).toHaveBeenCalledTimes(8);
      expect(findAliasSpy).toHaveBeenCalledTimes(1);
      expect(findAliasSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(7);
      expect(createAliasManySpy).toHaveBeenCalledTimes(1);
      expect(
        createAliasManySpy.mock.calls[0]?.[0].items.map((item) => item.objectKey)
      ).not.toContain(expiredKey);

      const nonEmptyUrl = expect.stringMatching(/\S/);
      const humanItem = refreshed[0];
      const aiItem = refreshed[1];
      if (humanItem.obj === ChatRoleEnum.Human) {
        expect(humanItem.value).toEqual([
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'f0.pdf',
              key: keys[0]!,
              url: nonEmptyUrl
            }
          },
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'f1.pdf',
              key: keys[1]!,
              url: nonEmptyUrl
            }
          },
          { file: undefined }
        ]);
      }
      if (aiItem.obj === ChatRoleEnum.AI) {
        expect(aiItem.value[0]?.inputContext?.content).toEqual([
          {
            type: 'file_url',
            key: keys[0]!,
            name: 'f0.pdf',
            url: nonEmptyUrl,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: keys[2]!,
            name: 'f2.pdf',
            url: nonEmptyUrl,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: keys[3]!,
            name: 'f3.pdf',
            url: nonEmptyUrl,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: keys[4]!,
            name: 'f4.pdf',
            url: nonEmptyUrl,
            fileType: ChatFileTypeEnum.document
          },
          { type: 'text', text: 'summary' }
        ]);
        const interactive = aiItem.value[0]?.interactive;
        if (interactive?.type === 'userInput') {
          expect(interactive.params.inputForm[0]?.value).toEqual([
            {
              type: ChatFileTypeEnum.document,
              name: 'f5.pdf',
              key: keys[5]!,
              url: nonEmptyUrl
            },
            {
              type: ChatFileTypeEnum.document,
              name: 'f6.pdf',
              key: keys[6]!,
              url: nonEmptyUrl
            }
          ]);
        }
      }

      // 2. workflowTool 多文件历史同样收敛为 1 次批量查库。
      findAliasSpy.mockClear();
      const toolHistories: HistoricalChatItemType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            {
              text: {
                content: JSON.stringify([
                  {
                    renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
                    value: keys.slice(0, 4).map((key, index) => ({
                      key,
                      name: `tool-${index}.pdf`,
                      type: ChatFileTypeEnum.document
                    }))
                  }
                ])
              }
            }
          ]
        }
      ];
      const refreshedTool = await addPreviewUrlToChatItems({
        histories: toolHistories,
        type: 'workflowTool'
      });
      expect(findAliasSpy).toHaveBeenCalledTimes(1);
      expect(findAliasSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(4);
      if (refreshedTool[0]?.obj === ChatRoleEnum.Human) {
        const parsed: unknown = JSON.parse(refreshedTool[0].value[0]?.text?.content ?? '[]');
        expect(parsed).toEqual([
          {
            renderTypeList: [FlowNodeInputTypeEnum.fileSelect],
            value: keys.slice(0, 4).map((key, index) => ({
              key,
              name: `tool-${index}.pdf`,
              type: ChatFileTypeEnum.document,
              url: nonEmptyUrl
            }))
          }
        ]);
      }

      // 3. presignVariablesFileUrls 跨多个文件变量共 8 个唯一文件（含 1 个过期文件），同样仅 1 次批量查库。
      findAliasSpy.mockClear();
      const varsResult = await presignVariablesFileUrls({
        variables: {
          groupA: keys.slice(0, 4).map((key, index) => ({
            key,
            name: `var-${index}.pdf`,
            type: ChatFileTypeEnum.document
          })),
          groupB: keys.slice(4, 8).map((key, index) => ({
            key,
            name: `var-${index + 4}.pdf`,
            type: ChatFileTypeEnum.document
          }))
        },
        variableConfig: [
          {
            key: 'groupA',
            label: 'A',
            description: '',
            type: VariableInputEnum.file,
            valueType: WorkflowIOValueTypeEnum.arrayString
          },
          {
            key: 'groupB',
            label: 'B',
            description: '',
            type: VariableInputEnum.file,
            valueType: WorkflowIOValueTypeEnum.arrayString
          }
        ]
      });
      expect(findAliasSpy).toHaveBeenCalledTimes(1);
      expect(findAliasSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(7);
      expect(varsResult).toEqual({
        groupA: keys.slice(0, 4).map((key, index) => ({
          key,
          name: `var-${index}.pdf`,
          type: ChatFileTypeEnum.document,
          url: nonEmptyUrl
        })),
        groupB: [
          ...keys.slice(4, 7).map((key, index) => ({
            key,
            name: `var-${index + 4}.pdf`,
            type: ChatFileTypeEnum.document,
            url: nonEmptyUrl
          })),
          {
            key: expiredKey,
            name: 'var-7.pdf',
            type: ChatFileTypeEnum.document
          }
        ]
      });
    } finally {
      headSpy.mockRestore();
      findAliasSpy.mockRestore();
      createAliasManySpy.mockRestore();
      global.chatBucket = originalChatBucket;
      mockCreateChatFilePreviewUrlGetter.mockImplementation(
        (options?: { expiredHours?: number }) => async (key: string, filename?: string) => {
          const { url } = await mockCreateGetChatFileURL({
            key,
            external: true,
            ...(filename ? { filename } : {}),
            ...options
          });
          return url;
        }
      );
    }
  });
});
