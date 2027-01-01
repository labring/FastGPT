import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { createFastZipBuffer } from '@test/utils/fastZip';
import { createAnydocFixture } from '@fastgpt/service/test/worker/readFile/anydocFixtures';
import * as workerFn from '@fastgpt/service/worker/function';
import { readCsvRawText } from '@fastgpt/service/worker/readFile/extension/csv';
import { prepareChatFiles, type ChatFileInput } from '@fastgpt/service/core/chat/file/service';
import { Readable } from 'node:stream';
import {
  AuthorizedFileManifestItemSchema,
  type AuthorizedFileManifestItem
} from '@fastgpt/dal/redis/workflow/runPayload';
import { axiosWithoutSSRF } from '@fastgpt/service/common/api/axios';
import {
  resolveFileSourceDeclaredExtension,
  resolveFileSourceForParse
} from '@fastgpt/service/common/file/read/source';
import { readFileContentBySource } from '@fastgpt/service/common/file/read/utils';
import { s3AccessLinkService } from '@fastgpt/service/common/s3/accessLink/accessLinkService';
import { s3DownloadAliasService } from '@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService';
import {
  addPreviewUrlToChatItems,
  type ChatFilePreviewUrlGetter
} from '@fastgpt/service/core/chat/utils';
import { formatAIChatUserQueryWithFiles } from '@fastgpt/service/core/chat/fileContext';
import { parseWorkflowAIInputFiles } from '@fastgpt/service/core/workflow/dispatch/ai/fileContext';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { runWithTestWorkflowContext } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type {
  ChatItemMiniType,
  HistoricalChatItemType,
  UserChatItemFileItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as chatS3SourceModule from '@fastgpt/service/common/s3/sources/chat';
import { getFileMaxSize } from '@fastgpt/service/common/file/utils';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';

const axiosGetMock = vi.hoisted(() => vi.fn());
const axiosHeadMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/api/axios')>();
  return {
    ...mod,
    axios: {
      get: axiosGetMock,
      head: axiosHeadMock
    }
  };
});

import {
  exportAuthorizedManifest,
  fromAuthorizedManifest,
  prepareWorkflowFileContext,
  type WorkflowFileContext
} from '@fastgpt/service/core/workflow/dispatch/context/file';
const scope = {
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  uid: 'user-1',
  chatId: 'chat-1'
};
const privateKey = 'chat/app/app-1/user-1/chat-1/report.pdf';

const createFile = (
  overrides: Partial<UserChatItemValueItemType['file']> = {}
): UserChatItemValueItemType => ({
  file: {
    type: ChatFileTypeEnum.file,
    name: 'report.pdf',
    url: '/uploading/report.pdf',
    ...overrides
  }
});

const createHistory = (file: UserChatItemValueItemType): ChatItemMiniType => ({
  obj: ChatRoleEnum.Human,
  value: [file]
});

describe('WorkflowFileContext 文件操作', () => {
  let originalSystemEnv: typeof global.systemInstanceConfig;
  beforeEach(() => {
    originalSystemEnv = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    axiosGetMock.mockReset();
    axiosHeadMock.mockReset();
  });
  afterEach(() => {
    global.systemInstanceConfig = originalSystemEnv;
    vi.restoreAllMocks();
  });

  it.each(['root', 'child'] as const)(
    'readBuffer 在 %s Context 中直读可信 Ref，并传递取消信号',
    async (kind) => {
      const { fileContext: root } = await prepareWorkflowFileContext({
        query: [createFile({ key: privateKey })],
        histories: [],
        scope,
        maxFileAmount: 2,
        maxBytesPerFile: 7,
        getPreviewUrl: vi.fn(async () => 'https://files.example.com/registered')
      });
      const fileContext =
        kind === 'root' ? root : await root.derive(['https://files.example.com/registered']);
      const materialize = vi
        .fn()
        .mockResolvedValue({ buffer: Buffer.from('internal'), metadata: {} });
      const getSource = vi.spyOn(fileContext, 'getSource').mockResolvedValue({
        source: { kind: 's3', sizeBytes: 8, metadata: {}, materialize },
        sourceKind: 'internal'
      });
      const signal = new AbortController().signal;
      expect(
        await fileContext.readBuffer({ url: 'https://files.example.com/registered', signal })
      ).toEqual(Buffer.from('internal'));
      expect(getSource).toHaveBeenCalledWith(
        fileContext.resolve('https://files.example.com/registered')
      );
      expect(materialize).toHaveBeenCalledWith({ signal });
      expect(axiosGetMock).not.toHaveBeenCalled();
      expect(() => getWorkflowContext()).toThrow('Workflow context is unavailable');
    }
  );

  it.each(['root', 'child'] as const)(
    'readBuffer 在 %s 中按自身额度读取动态外链，不登记新文件',
    async (kind) => {
      const { fileContext: root } = await prepareWorkflowFileContext({
        query: [],
        histories: [],
        scope,
        maxFileAmount: 2,
        maxBytesPerFile: 7
      });
      const fileContext = kind === 'root' ? root : await root.derive([]);
      const url = 'https://node.example.com/generated.pdf';
      const signal = new AbortController().signal;
      axiosGetMock.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('outside')]),
        headers: {}
      });
      expect(await fileContext.readBuffer({ url, signal })).toEqual(Buffer.from('outside'));
      expect(axiosGetMock).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          maxContentLength: 7,
          responseType: 'stream',
          signal
        })
      );
      expect(fileContext.resolve(url)).toBeUndefined();
      axiosGetMock.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('12345678')]),
        headers: {}
      });
      await expect(fileContext.readBuffer({ url })).rejects.toThrow('maximum allowed size');
    }
  );

  it.each(['root', 'child'] as const)(
    'prepareFiles 在 %s 中使用默认额度，保留显式额度和 Data URL 开关',
    async (kind) => {
      const files = [
        { url: 'https://files.example.com/a.pdf' },
        { url: 'https://files.example.com/b.pdf' },
        { url: 'data:image/png;base64,abc' }
      ];
      const { fileContext: root } = await prepareWorkflowFileContext({
        query: [],
        histories: [],
        scope,
        maxFileAmount: 1
      });
      const fileContext = kind === 'root' ? root : await root.derive([]);
      expect(await fileContext.prepareFiles({ files })).toHaveLength(1);
      expect(fileContext.resolve(files[0].url)?.type).toBe(ChatFileTypeEnum.document);
      expect(await fileContext.prepareFiles({ files, maxFiles: 0 })).toEqual([]);
      expect(await fileContext.prepareFiles({ files, maxFiles: 3 })).toHaveLength(2);
      expect(
        await fileContext.prepareFiles({ files, maxFiles: 3, allowDataUrl: true })
      ).toHaveLength(3);
    }
  );

  it('prepareFiles 复用私有 Ref 与文件身份，并隔离父子外链登记表', async () => {
    const url = 'https://files.example.com/private.pdf';
    const { fileContext: root } = await prepareWorkflowFileContext({
      query: [createFile({ key: privateKey })],
      histories: [],
      scope,
      maxFileAmount: 2,
      getPreviewUrl: vi.fn(async () => url)
    });
    const child = await root.derive([url]);
    const prepared = await child.prepareFiles({ files: [{ url }, { url }], maxFiles: 2 });
    expect(prepared).toEqual([
      { name: 'report.pdf', type: ChatFileTypeEnum.document, key: privateKey, url }
    ]);
    const externalUrl = 'https://child.example.com/new.pdf';
    await child.prepareFiles({ files: [{ url: externalUrl }] });
    expect(child.resolve(externalUrl)?.source.type).toBe('externalHttp');
    expect(root.resolve(externalUrl)).toBeUndefined();
    expect(await child.prepareFiles({ files: [{ url: '/relative.pdf' }] })).toEqual([]);
  });

  it('prepareFiles 仍校验上传域名白名单', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 2
    });
    getTestInstanceConfig().security.checkExternalFile = true;
    getTestInstanceConfig().security.fileUrlWhitelist = ['allowed.example.com'];
    await expect(
      fileContext.prepareFiles({ files: [{ url: 'https://blocked.example.com/a.pdf' }] })
    ).rejects.toThrow('Invalid file URL domain');
  });
});

describe('prepareWorkflowFileContext', () => {
  const originalS3BucketMap = global.s3BucketMap;
  let originalSystemEnv: typeof global.systemInstanceConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    axiosHeadMock.mockReset();
    axiosGetMock.mockReset();
    originalSystemEnv = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  afterEach(() => {
    global.s3BucketMap = originalS3BucketMap;
    global.systemInstanceConfig = originalSystemEnv;
    vi.restoreAllMocks();
  });

  it('保留文本和非 Human 历史，不共享可变消息对象', async () => {
    const text = { text: { content: 'question' } };
    const history = createHistory(text);
    const ai = { obj: ChatRoleEnum.AI, value: [{ text: { content: 'answer' } }] };
    const result = await prepareWorkflowFileContext({
      query: [text],
      histories: [history, ai],
      scope,
      maxFileAmount: 2
    });
    expect(result.query).toEqual([text]);
    expect(result.query[0]).not.toBe(text);
    expect(result.histories).toEqual([history, ai]);
    expect(result.histories[0].value[0]).not.toBe(text);
  });

  it('同一私有 key 并发登记只生成一个 Ref，所有原始 URL 均可解析', async () => {
    const urls = ['https://files.example.com/one', 'https://files.example.com/two'];
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 3,
      getPreviewUrl: async () => 'https://files.example.com/signed'
    });
    const refs = await Promise.all([
      ...urls.map((url) =>
        fileContext.register({
          file: { key: privateKey, url, name: '', type: ChatFileTypeEnum.file },
          source: 'variable'
        })
      ),
      fileContext.register({
        file: { key: privateKey, name: '', type: ChatFileTypeEnum.file },
        source: 'interactive'
      })
    ]);
    expect(refs.every((ref) => ref === refs[0])).toBe(true);
    expect(refs[0]?.name).toBe('report.pdf');
    for (const url of urls) expect(fileContext.resolve(url)).toBe(refs[0]);
    const child = await fileContext.derive([{ key: privateKey }]);
    expect(child.resolveChatFile('https://files.example.com/signed')).toMatchObject({
      key: privateKey
    });
    expect(child.getIdentity('https://files.example.com/signed')).toBe(`chat:${privateKey}`);
  });

  it.each(['external', 'private', 'registered-alias'] as const)(
    '历史 %s 文件先按身份去重再裁剪，保留首个文件元数据和文本顺序',
    async (kind) => {
      const firstUrl = 'https://files.example.com/first.pdf';
      const signedUrl = 'https://files.example.com/signed';
      const secondUrl = 'https://files.example.com/second.png';
      const excessUrl = 'https://files.example.com/excess.png';
      const firstFile = createFile({
        url: firstUrl,
        name: 'first.pdf',
        ...(kind !== 'external' ? { key: privateKey } : {})
      });
      const duplicateFile = createFile({
        url: kind === 'registered-alias' ? signedUrl : `${firstUrl}#alias`,
        name: 'duplicate.pdf',
        ...(kind === 'private' ? { key: privateKey } : {})
      });
      const histories: ChatItemMiniType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            { text: { content: 'before' } },
            firstFile,
            { text: { content: 'middle' } },
            duplicateFile,
            createFile({ url: secondUrl, name: 'second.png' }),
            createFile({ url: excessUrl }),
            { text: { content: 'after' } }
          ]
        }
      ];
      const snapshot = structuredClone(histories);
      const getPreviewUrl = vi.fn(async () => signedUrl);
      const result = await prepareWorkflowFileContext({
        query: kind === 'registered-alias' ? [firstFile] : [],
        histories,
        scope,
        maxFileAmount: 2,
        getPreviewUrl
      });

      expect(
        result.histories[0].value.map(
          (item) => ('file' in item ? item.file?.url : undefined) ?? item.text?.content
        )
      ).toEqual([
        'before',
        kind === 'external' ? firstUrl : signedUrl,
        'middle',
        secondUrl,
        'after'
      ]);
      expect(result.histories[0].value[1]).toMatchObject({ file: { name: 'first.pdf' } });
      expect(result.histories[0].value[3]).toMatchObject({
        file: { type: ChatFileTypeEnum.image }
      });
      expect(result.fileContext.resolve(excessUrl)).toBeUndefined();
      expect(getPreviewUrl).toHaveBeenCalledTimes(kind === 'external' ? 0 : 1);
      expect(axiosHeadMock).not.toHaveBeenCalled();
      expect(histories).toEqual(snapshot);
    }
  );

  it.each([0, 1.9])('历史文件按取整后的额度 %s 裁剪，文本始终保留', async (maxFileAmount) => {
    const { histories, fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [
        {
          obj: ChatRoleEnum.Human,
          value: [
            createFile({ url: 'https://files.example.com/first.pdf' }),
            { text: { content: 'history' } },
            createFile({ url: 'https://files.example.com/second.pdf' })
          ]
        }
      ],
      scope,
      maxFileAmount
    });
    expect(histories[0].value.filter((item) => 'file' in item && item.file)).toHaveLength(
      Math.floor(maxFileAmount)
    );
    expect(histories[0].value.filter((item) => item.text)).toEqual([
      { text: { content: 'history' } }
    ]);
    expect(fileContext.resolve('https://files.example.com/second.pdf')).toBeUndefined();
    expect(axiosHeadMock).not.toHaveBeenCalled();
  });

  it('派生 Context 去重继承别名，孙级只继承所选文件并拒绝越权读取', async () => {
    const first = 'https://files.example.com/one.pdf';
    const second = 'https://files.example.com/two.pdf';
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ url: first }), createFile({ url: second })],
      histories: [],
      scope,
      maxFileAmount: 3
    });
    const child = await fileContext.derive([first, `${first}#alias`]);
    expect(child.resolve(`${first}#alias`)).toBe(fileContext.resolve(first));
    const repeated = child.registerExternalFile({
      url: first,
      name: '重复',
      type: ChatFileTypeEnum.audio
    });
    expect(repeated).toBe(fileContext.resolve(first));
    const grandchild = await child.derive([first]);
    expect((await grandchild.getSource(first)).sourceKind).toBe('external');
    expect(grandchild.resolveChatFile(second)).toBeUndefined();
    expect(grandchild.getIdentity(second)).toBeUndefined();
    expect(grandchild.resolveInputFile({})).toBeUndefined();
    expect(fileContext.resolveInputFile({})).toBeUndefined();
    await expect(grandchild.getSource(second)).rejects.toThrow('not selected');
    await expect(grandchild.getSource(fileContext.resolve(second)!)).rejects.toThrow(
      'not selected'
    );
    await expect(fileContext.getSource('https://files.example.com/missing')).rejects.toThrow(
      'not registered'
    );
    await expect(child.derive(['/relative.pdf'])).rejects.toThrow(
      'Invalid child workflow file URL'
    );
    await expect(child.derive([{}])).rejects.toThrow('Invalid child workflow file URL');
    getTestInstanceConfig().security.checkExternalFile = true;
    getTestInstanceConfig().security.fileUrlWhitelist = ['allowed.example.com'];
    await expect(child.derive(['https://blocked.example.com/a.pdf'])).rejects.toThrow(
      'Invalid child workflow file URL'
    );
  });

  it.each(['variable', 'interactive'] as const)('%s 登记拒绝无效外链', async (source) => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 2
    });
    await expect(
      fileContext.register({ file: { url: '', type: ChatFileTypeEnum.file }, source })
    ).rejects.toThrow(`Invalid workflow ${source} file URL`);
  });

  it.each([undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    '私有来源拒绝非法大小 %s，获取正文前失败',
    async (contentLength) => {
      const { fileContext } = await prepareWorkflowFileContext({
        query: [createFile({ key: privateKey })],
        histories: [],
        scope,
        maxFileAmount: 2,
        getPreviewUrl: async () => 'https://files.example.com/signed'
      });
      const downloadObject = vi.fn();
      global.s3BucketMap = {
        [S3Buckets.private]: {
          client: { getObjectMetadata: async () => ({ contentLength }), downloadObject }
        }
      } as any;
      await expect(fileContext.getSource('https://files.example.com/signed')).rejects.toThrow(
        'invalid metadata'
      );
      expect(downloadObject).not.toHaveBeenCalled();
    }
  );

  it('私有来源缺少 bucket 或正文时明确失败，损坏的编码名称原样保留', async () => {
    const key = privateKey.replace('.pdf', '');
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ key })],
      histories: [],
      scope,
      maxFileAmount: 2,
      getPreviewUrl: async () => 'https://files.example.com/signed'
    });
    global.s3BucketMap = {} as any;
    await expect(fileContext.getSource('https://files.example.com/signed')).rejects.toThrow(
      'not initialized'
    );
    global.s3BucketMap = {
      [S3Buckets.private]: {
        client: {
          getObjectMetadata: async () => ({
            contentLength: 0,
            metadata: { originFilename: '%invalid' }
          }),
          downloadObject: async () => ({})
        }
      }
    } as any;
    const { source, imageParsePrefix } = await fileContext.getSource(
      'https://files.example.com/signed'
    );
    expect(source.metadata.filename).toBe('%invalid');
    expect(imageParsePrefix).toBe(`${key}-parsed`);
    await expect(source.materialize({ signal: new AbortController().signal })).rejects.toThrow(
      'no body'
    );
  });

  it('uses the system file size limit by default', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
    });

    expect(fileContext.limits).toEqual({
      maxFileAmount: 20,
      maxBytesPerFile: getFileMaxSize()
    });
  });

  it('validates, signs and deduplicates the same private key across query and history', async () => {
    const queryFile = createFile({ key: privateKey });
    const historyFile = createFile({ key: privateKey, url: 'https://old.example.com/report.pdf' });
    const getPreviewUrl = vi
      .fn()
      .mockResolvedValue('https://files.example.com/api/system/file/d/signed');

    const {
      fileContext,
      getPreviewUrl: cachedGetPreviewUrl,
      query,
      histories
    } = await prepareWorkflowFileContext({
      query: [queryFile],
      histories: [createHistory(historyFile)],
      scope,
      maxFileAmount: 20,
      maxBytesPerFile: 1024,
      getPreviewUrl
    });
    const queryUrl = query[0].file!.url;
    const historyUrl = (histories[0].value[0] as UserChatItemValueItemType).file!.url;

    expect(getPreviewUrl).toHaveBeenCalledTimes(1);
    expect(queryUrl).toBe('https://files.example.com/api/system/file/d/signed');
    expect(historyUrl).toBe('https://files.example.com/api/system/file/d/signed');
    expect(queryFile.file?.url).toBe('/uploading/report.pdf');
    expect(historyFile.file?.url).toBe('https://old.example.com/report.pdf');

    const queryRef = fileContext.resolve(queryUrl);
    const historyRef = fileContext.resolve('https://old.example.com/report.pdf');
    expect(queryRef).toBe(historyRef);
    expect(queryRef?.source).toEqual({ type: 'chatObject', objectKey: privateKey });
    expect(fileContext.resolveChatFile(queryUrl)).toEqual({
      type: ChatFileTypeEnum.document,
      name: 'report.pdf',
      key: privateKey,
      url: 'https://files.example.com/api/system/file/d/signed'
    });
    expect(fileContext.getIdentity(queryUrl)).toBe(`chat:${privateKey}`);
    expect(fileContext.resolve('https://unknown.example.com/new.pdf')).toBeUndefined();

    await cachedGetPreviewUrl(privateKey);
    expect(getPreviewUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['source type', 'chat/skillEdit/app-1/user-1/chat-1/report.pdf'],
    ['source id', 'chat/app/app-2/user-1/chat-1/report.pdf'],
    ['uid', 'chat/app/app-1/user-2/chat-1/report.pdf'],
    ['chat id', 'chat/app/app-1/user-1/chat-2/report.pdf']
  ])('rejects a private key with mismatched %s', async (_name, key) => {
    await expect(
      prepareWorkflowFileContext({
        query: [createFile({ key })],
        histories: [],
        scope,
        maxFileAmount: 20,
        getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
      })
    ).rejects.toThrow('does not belong to the current workflow');
  });

  it('skips a history private key that does not belong to the current workflow', async () => {
    const invalidHistoryKey = 'chat/app/app-1/user-1/other-chat/report.pdf';
    const historyFile = createFile({ key: invalidHistoryKey });
    const getPreviewUrl = vi.fn();

    const { histories } = await prepareWorkflowFileContext({
      query: [],
      histories: [createHistory(historyFile)],
      scope,
      maxFileAmount: 20,
      getPreviewUrl
    });

    expect(getPreviewUrl).not.toHaveBeenCalled();
    expect(histories[0].value).toEqual([]);
    expect(historyFile.file?.key).toBe(invalidHistoryKey);
  });

  it('registers absolute external URLs and skips invalid history URLs', async () => {
    const queryFile = createFile({ key: undefined, url: 'https://cdn.example.com/report.pdf' });
    const invalidHistoryFile = createFile({ key: undefined, url: '/api/system/file/d/legacy' });

    const { fileContext, histories } = await prepareWorkflowFileContext({
      query: [queryFile],
      histories: [createHistory(invalidHistoryFile)],
      scope,
      maxFileAmount: 5,
      maxBytesPerFile: 512,
      getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
    });

    expect(fileContext.resolve(queryFile.file!.url)?.source).toEqual({
      type: 'externalHttp',
      url: 'https://cdn.example.com/report.pdf'
    });
    expect(fileContext.resolve(invalidHistoryFile.file!.url)).toBeUndefined();
    expect(histories[0].value).toEqual([]);
    expect(invalidHistoryFile.file?.url).toBe('/api/system/file/d/legacy');
    expect(fileContext.limits).toEqual({ maxFileAmount: 5, maxBytesPerFile: 512 });
  });

  it('registers trusted variable and interactive files after context creation', async () => {
    const getPreviewUrl = vi.fn().mockResolvedValue('https://files.example.com/signed-variable');
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl
    });

    const privateRef = await fileContext.register({
      file: {
        key: privateKey,
        name: 'report.pdf',
        type: ChatFileTypeEnum.file
      },
      source: 'variable'
    });
    const externalRef = await fileContext.register({
      file: {
        url: 'https://external.example.com/form.pdf',
        name: 'form.pdf',
        type: ChatFileTypeEnum.file
      },
      source: 'interactive'
    });

    expect(privateRef?.source).toEqual({ type: 'chatObject', objectKey: privateKey });
    expect(externalRef?.source).toEqual({
      type: 'externalHttp',
      url: 'https://external.example.com/form.pdf'
    });
    expect(fileContext.resolve('https://files.example.com/signed-variable')).toBe(privateRef);
    expect(fileContext.resolve('https://external.example.com/form.pdf')).toBe(externalRef);

    await expect(
      fileContext.register({
        file: {
          key: 'chat/app/other-app/user-1/chat-1/report.pdf',
          name: 'report.pdf',
          type: ChatFileTypeEnum.file
        },
        source: 'interactive'
      })
    ).rejects.toThrow('does not belong to the current workflow');
  });

  it('derives an isolated child context from selected parent files and new external URLs', async () => {
    const firstKey = privateKey;
    const secondKey = 'chat/app/app-1/user-1/chat-1/other.pdf';
    const firstFile = createFile({ key: firstKey });
    const secondFile = createFile({ key: secondKey });
    const getPreviewUrl = vi.fn(async (key: string) => `https://files.example.com/${key}`);
    const { fileContext, query } = await prepareWorkflowFileContext({
      query: [firstFile, secondFile],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl
    });
    const firstUrl = query[0].file!.url;
    const secondUrl = query[1].file!.url;
    const childExternalUrl = 'https://child.example.com/generated.pdf';

    const childContext = await fileContext.derive([firstUrl, childExternalUrl]);

    expect(childContext.resolve(firstUrl)).toBe(fileContext.resolve(firstUrl));
    expect(childContext.resolve(secondUrl)).toBeUndefined();
    expect(
      childContext.resolveInputFile({
        key: firstKey,
        name: 'report.pdf',
        type: ChatFileTypeEnum.file
      })
    ).toBe(fileContext.resolve(firstUrl));
    expect(childContext.resolve(childExternalUrl)?.source).toEqual({
      type: 'externalHttp',
      url: childExternalUrl
    });
    await expect(childContext.getSource(fileContext.resolve(secondUrl)!)).rejects.toThrow(
      'not selected'
    );
    expect(getPreviewUrl).toHaveBeenCalledTimes(2);
  });

  it('does not let a conflicting URL bypass an unknown child private key', async () => {
    const queryFile = createFile({ key: privateKey });
    const { fileContext } = await prepareWorkflowFileContext({
      query: [queryFile],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl: vi.fn().mockResolvedValue('https://files.example.com/selected')
    });

    await expect(
      fileContext.derive([
        {
          key: 'chat/app/app-1/user-1/other-chat/unknown.pdf',
          url: queryFile.file!.url,
          name: 'unknown.pdf',
          type: ChatFileTypeEnum.file
        }
      ])
    ).rejects.toThrow('not registered in the parent context');
  });

  it('直接派生即提供登记能力，并发登记去重且不超额，不替换 Context 和 register 引用', async () => {
    const getPreviewUrl = vi.fn(async (key: string) => `https://files.example.com/${key}`);
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 1,
      getPreviewUrl
    });
    const child = await fileContext.derive([]);
    const parentRegister = vi.spyOn(fileContext, 'register');
    const register = child.register;
    expect(typeof register).toBe('function');
    const file = { key: privateKey, name: 'report.pdf', type: ChatFileTypeEnum.file };
    const [first, duplicate, overflow] = await Promise.all([
      register({ file, source: 'interactive' }),
      register({ file, source: 'interactive' }),
      register({
        file: { ...file, key: 'chat/app/app-1/user-1/chat-1/overflow.pdf' },
        source: 'interactive'
      })
    ]);
    expect(first).toBeDefined();
    expect(duplicate).toBe(first);
    expect(overflow).toBeUndefined();
    expect(child.register).toBe(register);
    expect(child.resolveInputFile(file)).toBe(first);
    expect(child.resolve(first!.modelUrl)).toBe(fileContext.resolve(first!.modelUrl));
    expect(parentRegister).toHaveBeenCalledExactlyOnceWith({ file, source: 'interactive' });
    expect(getPreviewUrl).toHaveBeenCalledTimes(1);
  });

  it('父级拒绝或抛错不占 Child 额度，登记队列继续接收后续文件', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 1
    });
    const acceptedFile = {
      url: 'https://files.example.com/accepted.pdf',
      type: ChatFileTypeEnum.file
    };
    const acceptedRef = await fileContext.register({ file: acceptedFile, source: 'interactive' });
    expect(acceptedRef).toBeDefined();
    const parentRegister = vi
      .spyOn(fileContext, 'register')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('registration failed'));
    const child = await fileContext.derive([]);
    const rejectedFile = { ...acceptedFile, url: 'https://files.example.com/rejected.pdf' };
    const failedFile = { ...acceptedFile, url: 'https://files.example.com/failed.pdf' };

    await expect(
      child.register({ file: rejectedFile, source: 'interactive' })
    ).resolves.toBeUndefined();
    expect(child.resolve(rejectedFile.url)).toBeUndefined();
    await expect(child.register({ file: failedFile, source: 'interactive' })).rejects.toThrow(
      'registration failed'
    );
    expect(child.resolve(failedFile.url)).toBeUndefined();

    await expect(child.register({ file: acceptedFile, source: 'interactive' })).resolves.toBe(
      acceptedRef
    );
    expect(child.resolve(acceptedFile.url)).toBe(acceptedRef);
    expect(parentRegister).toHaveBeenCalledTimes(3);
  });

  it('孙级登记依次经过父级额度和根级鉴权，失败后仍可登记且可按可信来源读取', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 1,
      getPreviewUrl: vi.fn(async (key: string) => `https://files.example.com/${key}`)
    });
    const child = await fileContext.derive([]);
    const grandchild = await child.derive([]);
    const file = { key: privateKey, name: 'report.pdf', type: ChatFileTypeEnum.file };
    await expect(
      grandchild.register({
        file: { ...file, key: 'chat/app/app-1/user-1/other-chat/report.pdf' },
        source: 'interactive'
      })
    ).rejects.toThrow('does not belong to the current workflow');
    const ref = await grandchild.register({ file, source: 'interactive' });
    expect(ref).toBeDefined();
    expect(child.resolveInputFile(file)).toBe(ref);
    expect(grandchild.resolveInputFile(file)).toBe(ref);
    const getSource = vi.spyOn(fileContext, 'getSource').mockResolvedValue({
      source: { kind: 's3' } as any,
      sourceKind: 'internal'
    });
    expect(await grandchild.getSource(ref!)).toEqual(await fileContext.getSource(ref!));
    expect(getSource).toHaveBeenCalledWith(ref);
    const sibling = await child.derive([]);
    expect(
      await sibling.register({
        file: { ...file, key: 'chat/app/app-1/user-1/chat-1/overflow.pdf' },
        source: 'interactive'
      })
    ).toBeUndefined();
    expect(sibling.resolveInputFile(file)).toBeUndefined();
    getSource.mockRestore();
  });

  it('派生时选中的新外链和去重后的继承文件共同占用登记额度', async () => {
    const { fileContext, query } = await prepareWorkflowFileContext({
      query: [createFile({ key: privateKey })],
      histories: [],
      scope,
      maxFileAmount: 2,
      getPreviewUrl: vi.fn(async (key: string) => `https://files.example.com/${key}`)
    });
    const firstUrl = query[0].file!.url;
    const externalUrl = 'https://child.example.com/new.pdf';
    const child = await fileContext.derive([firstUrl, `${firstUrl}#alias`, externalUrl]);
    expect(
      await child.register({
        file: { url: externalUrl, type: ChatFileTypeEnum.file },
        source: 'interactive'
      })
    ).toBe(child.resolve(externalUrl));
    expect(
      await child.register({
        file: { url: 'https://child.example.com/overflow.pdf', type: ChatFileTypeEnum.file },
        source: 'interactive'
      })
    ).toBeUndefined();
    expect(fileContext.resolve(externalUrl)).toBeUndefined();
  });

  it('propagates an invalid signer result as a system error for history files', async () => {
    await expect(
      prepareWorkflowFileContext({
        query: [],
        histories: [createHistory(createFile({ key: privateKey }))],
        scope,
        maxFileAmount: 20,
        getPreviewUrl: vi.fn().mockResolvedValue('/api/system/file/d/relative')
      })
    ).rejects.toThrow('signer must return an absolute HTTP(S) URL');
  });

  it('rejects invalid query URLs and configured non-whitelisted domains', async () => {
    await expect(
      prepareWorkflowFileContext({
        query: [createFile({ key: undefined, url: '/api/system/file/d/legacy' })],
        histories: [],
        scope,
        maxFileAmount: 20,
        getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
      })
    ).rejects.toThrow('Invalid workflow file URL');

    Object.assign(getTestInstanceConfig().security, {
      checkExternalFile: true,
      fileUrlWhitelist: ['allowed.example.com']
    });
    await expect(
      prepareWorkflowFileContext({
        query: [createFile({ key: undefined, url: 'https://blocked.example.com/a.pdf' })],
        histories: [],
        scope,
        maxFileAmount: 20,
        getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
      })
    ).rejects.toThrow('Invalid workflow file URL');
  });

  it('returns a lazy trusted S3 source without repeating the business size limit', async () => {
    const getObjectMetadata = vi.fn().mockResolvedValue({
      contentLength: 5,
      contentType: 'application/pdf',
      metadata: { originFilename: 'report.pdf' }
    });
    const downloadObject = vi
      .fn()
      .mockResolvedValue({ body: Readable.from([Buffer.from('hello')]) });
    global.s3BucketMap = {
      ...originalS3BucketMap,
      [S3Buckets.private]: {
        client: { getObjectMetadata, downloadObject }
      } as any
    };
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ key: privateKey })],
      histories: [],
      scope,
      maxFileAmount: 20,
      maxBytesPerFile: 5,
      getPreviewUrl: vi.fn().mockResolvedValue('https://files.example.com/signed')
    });
    const ref = fileContext.resolve('https://files.example.com/signed')!;

    const sourceResult = await fileContext.getSource(ref);
    expect(sourceResult).toMatchObject({
      source: {
        kind: 's3',
        sizeBytes: 5,
        metadata: { filename: 'report.pdf', contentType: 'application/pdf' }
      },
      sourceKind: 'internal',
      imageParsePrefix: 'chat/app/app-1/user-1/chat-1/report-parsed'
    });
    expect(downloadObject).not.toHaveBeenCalled();
    await expect(
      sourceResult.source.materialize({ signal: new AbortController().signal })
    ).resolves.toMatchObject({ buffer: Buffer.from('hello') });
    expect(downloadObject).toHaveBeenCalledWith({
      key: privateKey,
      abortSignal: expect.any(AbortSignal)
    });

    getObjectMetadata.mockResolvedValueOnce({ contentLength: 6, metadata: {} });
    await expect(fileContext.getSource(ref)).resolves.toMatchObject({
      source: { kind: 's3', sizeBytes: 6 }
    });
  });

  it('reuses preview signer S3 metadata once for unnamed opaque images and verifies non-opaque keys without overriding explicit names', async () => {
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
    const opaqueImageKey = 'chat/app/app-1/user-1/chat-1/file/0123456789abcdef0123456789abcdef.png';
    const fallbackImageKey =
      'chat/app/app-1/user-1/chat-1/file/fedcba9876543210fedcba9876543210.png';
    const legacyNamedKey = 'chat/app/app-1/user-1/chat-1/demo.zip';
    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const getObjectMetadataSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockImplementation(async ({ key }) => {
        if (key === opaqueImageKey) {
          return {
            bucket: S3Buckets.private,
            key,
            contentLength: 12,
            contentType: 'image/png',
            metadata: { originFilename: encodeURIComponent('设计稿 logo.png') }
          };
        }
        if (key === legacyNamedKey) {
          return {
            bucket: S3Buckets.private,
            key,
            contentLength: 24,
            contentType: 'application/zip',
            metadata: { originFilename: encodeURIComponent('server-side-name.zip') }
          };
        }
        throw new Error('metadata unavailable');
      });
    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    vi.spyOn(chatSource, 'createExternalUrl').mockImplementation(async ({ key }) => ({
      bucket: S3Buckets.private,
      key,
      url: `https://files.example.com/signed/${key.split('/').pop()}`
    }));
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    vi.spyOn(chatS3SourceModule, 'createChatFilePreviewUrlGetter').mockImplementation(
      actualCreateChatFilePreviewUrlGetter
    );

    try {
      const { query, fileContext } = await prepareWorkflowFileContext({
        query: [
          createFile({ type: ChatFileTypeEnum.image, name: '', key: opaqueImageKey }),
          createFile({ type: ChatFileTypeEnum.image, name: '', key: fallbackImageKey }),
          createFile({ type: ChatFileTypeEnum.unknown, name: 'demo.zip', key: legacyNamedKey })
        ],
        histories: [],
        scope,
        maxFileAmount: 20
      });

      expect(query[0]?.file?.name).toBe('设计稿 logo.png');
      expect(
        fileContext.resolve('https://files.example.com/signed/0123456789abcdef0123456789abcdef.png')
          ?.name
      ).toBe('设计稿 logo.png');
      expect(query[1]?.file?.name).toBe('fedcba9876543210fedcba9876543210.png');
      expect(query[2]?.file?.name).toBe('demo.zip');
      expect(getObjectMetadataSpy).toHaveBeenCalledTimes(3);
      expect(getObjectMetadataSpy).toHaveBeenNthCalledWith(1, { key: opaqueImageKey });
      expect(getObjectMetadataSpy).toHaveBeenNthCalledWith(2, { key: fallbackImageKey });
      expect(getObjectMetadataSpy).toHaveBeenNthCalledWith(3, { key: legacyNamedKey });
    } finally {
      global.chatBucket = originalChatBucket;
    }
  });

  it.each([
    ['root', '报告', 'remote.pdf'],
    ['root', '报告.', 'remote.pdf'],
    ['root', 'https://cdn.example.com/download?token=signed.value', 'remote.pdf'],
    ['root', '', 'remote.pdf'],
    ['root', 'trusted.pdf', 'trusted.pdf'],
    ['root', 'trusted.pdf', 'trusted.pdf', 'detected.docx'],
    ['root', '报告', 'detected.pdf', 'detected.pdf'],
    ['root', '报告', 'remote.pdf', 'detected'],
    ['inherited', 'https://cdn.example.com/download?token=signed.value', 'remote.pdf'],
    ['child', 'https://cdn.example.com/download?token=signed.value', 'remote.pdf']
  ])(
    '%s Context 的外链名称 %s 只在带有效后缀时覆盖响应文件名',
    async (kind, name, expectedFilename, filename?: string) => {
      const { fileContext } = await prepareWorkflowFileContext({
        query: [],
        histories: [],
        scope,
        maxFileAmount: 20
      });
      const url = 'https://cdn.example.com/download?token=signed.value';
      const rootRef =
        kind === 'child'
          ? undefined
          : fileContext.registerExternalFile({ url, name, filename, type: ChatFileTypeEnum.file });
      const context = kind === 'root' ? fileContext : await fileContext.derive([url]);
      const ref = context.resolve(url)!;
      if (kind === 'inherited') expect(ref).toBe(rootRef);
      if (kind === 'child') expect(fileContext.resolve(url)).toBeUndefined();
      const displayName = ref.name;
      axiosGetMock.mockResolvedValueOnce({
        data: Readable.from([Buffer.from('%PDF-1.7\n')]),
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="remote.pdf"'
        }
      });
      const { source } = await context.getSource(ref);
      const result = await source.materialize({ signal: new AbortController().signal });
      expect(result.metadata.filename).toBe(expectedFilename);
      expect(resolveFileSourceDeclaredExtension(result.metadata)).toBe('pdf');
      expect(ref.name).toBe(displayName);
    }
  );

  it.each(['root', 'inherited', 'child'] as const)(
    '%s Context 复用探测文件名，通用下载响应仍可选择 PDF 解析器',
    async (kind) => {
      const url = 'https://cdn.example.com/download';
      axiosHeadMock.mockResolvedValue({ headers: { 'content-type': 'application/octet-stream' } });
      axiosGetMock.mockImplementation(async () => ({
        status: 200,
        data: Readable.from([Buffer.from('%PDF-1.7\n')]),
        headers: { 'content-type': 'application/octet-stream' }
      }));
      const file = createFile({ url, name: '报告' });
      const { fileContext } = await prepareWorkflowFileContext({
        query: kind === 'child' ? [] : [file],
        histories: [],
        scope,
        maxFileAmount: 20
      });
      const context = kind === 'root' ? fileContext : await fileContext.derive([file.file!]);
      const ref = context.resolve(url)!;
      expect(ref).toMatchObject({ name: '报告', filename: 'download.pdf' });
      if (kind === 'inherited') expect(ref).toBe(fileContext.resolve(url));
      if (kind === 'child') expect(fileContext.resolve(url)).toBeUndefined();
      expect(
        await prepareChatFiles({ files: [{ url }], maxFiles: 1, fileContext: context })
      ).toEqual([{ url, name: '报告', filename: 'download.pdf', type: ChatFileTypeEnum.document }]);
      expect(axiosHeadMock).toHaveBeenCalledTimes(1);
      expect(axiosGetMock).toHaveBeenCalledTimes(1);

      const { source } = await context.getSource(url);
      expect(source.metadata.filename).toBe('download.pdf');
      const result = await source.materialize({ signal: new AbortController().signal });
      expect(result.metadata.filename).toBe('download.pdf');
      expect(resolveFileSourceDeclaredExtension(result.metadata)).toBe('pdf');
      expect(axiosGetMock).toHaveBeenCalledTimes(2);
    }
  );

  it('returns a lazy External source and enforces the streamed business size when materialized', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ key: undefined, url: 'https://cdn.example.com/report.pdf' })],
      histories: [],
      scope,
      maxFileAmount: 20,
      maxBytesPerFile: 5,
      getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
    });
    const ref = fileContext.resolve('https://cdn.example.com/report.pdf')!;
    axiosGetMock.mockResolvedValueOnce({
      data: Readable.from([Buffer.from('hello')]),
      headers: {
        'content-length': '5',
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="external.pdf"'
      }
    });

    const sourceResult = await fileContext.getSource(ref);
    expect(sourceResult).toMatchObject({
      source: {
        kind: 'externalHttp',
        maxSizeBytes: 5,
        metadata: { filename: 'report.pdf' }
      },
      sourceKind: 'external'
    });
    expect(axiosGetMock).not.toHaveBeenCalled();
    await expect(
      sourceResult.source.materialize({ signal: new AbortController().signal })
    ).resolves.toEqual({
      buffer: Buffer.from('hello'),
      metadata: { filename: 'report.pdf', contentType: 'application/pdf' }
    });
    expect(axiosGetMock).toHaveBeenCalledWith(
      'https://cdn.example.com/report.pdf',
      expect.objectContaining({ responseType: 'stream', maxContentLength: 5 })
    );

    const oversizedStream = Readable.from([Buffer.from('ignored')]);
    const destroySpy = vi.spyOn(oversizedStream, 'destroy');
    axiosGetMock.mockResolvedValueOnce({
      data: oversizedStream,
      headers: { 'content-length': '6' }
    });
    await expect(
      sourceResult.source.materialize({ signal: new AbortController().signal })
    ).rejects.toThrow('maximum allowed size');
    expect(destroySpy).toHaveBeenCalled();

    axiosGetMock.mockResolvedValueOnce({
      data: Readable.from([Buffer.from('123'), Buffer.from('456')]),
      headers: {}
    });
    await expect(
      sourceResult.source.materialize({ signal: new AbortController().signal })
    ).rejects.toThrow('maximum allowed size');
  });

  it('rejects refs that were not created by the current context', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
    });

    await expect(
      fileContext.getSource({
        name: 'forged.pdf',
        type: ChatFileTypeEnum.file,
        modelUrl: 'https://evil.example.com/a.pdf',
        source: { type: 'externalHttp', url: 'https://evil.example.com/a.pdf' }
      })
    ).rejects.toThrow('not registered');
  });

  it('returns signed runtime chat inputs without mutating caller data', async () => {
    const query = [createFile({ key: privateKey })];
    const histories = [createHistory(createFile({ key: privateKey }))];
    const prepared = await prepareWorkflowFileContext({
      query,
      histories,
      scope,
      maxFileAmount: 2,
      getPreviewUrl: vi.fn().mockResolvedValue('https://files.example.com/signed')
    });

    expect(prepared.query[0].file?.url).toBe('https://files.example.com/signed');
    expect((prepared.histories[0].value[0] as UserChatItemValueItemType).file?.url).toBe(
      'https://files.example.com/signed'
    );
    expect(query[0].file?.url).toBe('/uploading/report.pdf');
    expect((histories[0].value[0] as UserChatItemValueItemType).file?.url).toBe(
      '/uploading/report.pdf'
    );
  });

  it('narrows HistoricalChatItemType with unsigned Human file and sparse legacy AI tool into ChatItemMiniType', async () => {
    const historicalItems: HistoricalChatItemType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            file: {
              type: ChatFileTypeEnum.file,
              key: privateKey,
              name: 'spec.pdf'
            }
          }
        ]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            tool: {
              id: 'legacy-tool-1',
              hideDetails: true
            }
          }
        ],
        userGoodFeedback: null,
        userBadFeedback: null
      }
    ];

    const prepared = await prepareWorkflowFileContext({
      query: [],
      histories: historicalItems,
      scope,
      maxFileAmount: 2,
      getPreviewUrl: vi.fn().mockResolvedValue('https://files.example.com/signed-historical')
    });

    const narrowedHuman = prepared.histories[0];
    expect(narrowedHuman.obj).toBe(ChatRoleEnum.Human);
    if (narrowedHuman.obj === ChatRoleEnum.Human) {
      expect(narrowedHuman.value[0]?.file).toMatchObject({
        key: privateKey,
        name: 'spec.pdf',
        url: 'https://files.example.com/signed-historical'
      });
    }

    const narrowedAi = prepared.histories[1];
    expect(narrowedAi.obj).toBe(ChatRoleEnum.AI);
    if (narrowedAi.obj === ChatRoleEnum.AI) {
      expect(narrowedAi.userGoodFeedback).toBeUndefined();
      expect(narrowedAi.userBadFeedback).toBeUndefined();
      expect(narrowedAi.value[0]?.tool).toMatchObject({
        id: 'legacy-tool-1',
        hideDetails: true
      });
    }
  });
});

describe('prepareWorkflowFileContext — 外链登记与派生', () => {
  const prepareExternal = async (
    fileContext: import('@fastgpt/service/core/workflow/dispatch/context/file').WorkflowFileContext,
    file: ChatFileInput
  ) => {
    const [result] = await prepareChatFiles({ files: [file], maxFiles: 1, fileContext });
    return fileContext.resolve(result.url)!;
  };
  let savedEnv: typeof global.systemInstanceConfig;
  beforeEach(() => {
    savedEnv = global.systemInstanceConfig;
    axiosHeadMock.mockReset().mockResolvedValue({ headers: { 'content-type': 'image/png' } });
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  afterEach(() => {
    global.systemInstanceConfig = savedEnv;
  });

  const prepare = (query: UserChatItemValueItemType[] = [], maxFileAmount = 20) =>
    prepareWorkflowFileContext({
      query,
      histories: [],
      scope,
      maxFileAmount,
      getPreviewUrl: vi.fn<chatS3SourceModule.S3ChatFilePreviewUrlGetter>()
    });

  it.each(['variable', 'query', 'child'] as const)(
    '%s 中手动输入的文件短链登记后仍使用真实文件名解析',
    async (entry) => {
      const url =
        'https://files.example.com/api/system/file/d/workflowFileAlias.hscf3.ExampleSignatureValue1234';
      const file = { url, name: url, type: ChatFileTypeEnum.file };
      axiosHeadMock.mockResolvedValue({
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'inline; filename="test_file.txt"'
        }
      });
      axiosGetMock.mockImplementation(async () => ({
        data: Readable.from([Buffer.from('file content')]),
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      }));
      const { fileContext } = await prepare(entry === 'query' ? [{ file }] : []);
      const context = await (async () => {
        if (entry === 'child') return fileContext.derive([file]);
        if (entry === 'variable') await fileContext.register({ file, source: 'variable' });
        return fileContext;
      })();

      expect(context.resolve(url)).toMatchObject({ name: url, filename: 'test_file.txt' });
      const { source } = await context.getSource(url);
      const materialized = await source.materialize({ signal: new AbortController().signal });
      expect(materialized.metadata.filename).toBe('test_file.txt');
      expect(resolveFileSourceDeclaredExtension(materialized.metadata)).toBe('txt');
      expect(axiosHeadMock).toHaveBeenCalledTimes(1);
    }
  );

  it('短链探测没有文件元数据时，签名不能覆盖下载响应文件名或文本兜底', async () => {
    const url = 'https://files.example.com/f/workflowFileAlias.hscf3.ExampleSignatureValue1234';
    axiosHeadMock.mockResolvedValue({ headers: {} });
    axiosGetMock.mockImplementation(async () => ({
      status: 200,
      data: Readable.from([Buffer.from('plain text')]),
      headers: {}
    }));
    const { fileContext } = await prepare();
    await fileContext.register({
      file: { url, name: url, type: ChatFileTypeEnum.file },
      source: 'variable'
    });

    const { source } = await fileContext.getSource(url);
    const { extension, source: resolved } = await resolveFileSourceForParse({ source });
    const materialized = await resolved.materialize({ signal: new AbortController().signal });
    expect(extension).toBe('txt');
    expect(materialized.metadata.filename).toBe('file');
  });

  it('外部 CDN 上形如 v2 短链的普通文件名在工作流读取时保留文件名与扩展名', async () => {
    const url =
      'https://cdn.example.com/reports/v2-quarterlyreport-2026-A1B2C3D4E5F6G7H8I9J0K1.pdf';
    axiosGetMock.mockImplementation(async () => ({
      status: 200,
      data: Readable.from([Buffer.from('%PDF-1.7')]),
      headers: { 'content-type': 'application/octet-stream' }
    }));
    const { fileContext } = await prepare();
    await fileContext.register({
      file: { url, name: url, type: ChatFileTypeEnum.file },
      source: 'variable'
    });

    const { source } = await fileContext.getSource(url);
    const materialized = await source.materialize({ signal: new AbortController().signal });
    expect(materialized.metadata.filename).toBe(
      'v2-quarterlyreport-2026-A1B2C3D4E5F6G7H8I9J0K1.pdf'
    );
    expect(resolveFileSourceDeclaredExtension(materialized.metadata)).toBe('pdf');
    expect(axiosHeadMock).not.toHaveBeenCalled();
  });

  it('classifies query and history before registration and shares concurrent requests', async () => {
    const url = 'https://files.example.com/opaque';
    const file = createFile({ url, name: 'photo', type: ChatFileTypeEnum.file });
    const result = await prepareWorkflowFileContext({
      query: [file, file],
      histories: [createHistory(file)],
      scope,
      maxFileAmount: 20
    });
    expect(axiosHeadMock).toHaveBeenCalledTimes(1);
    expect(result.query.every((item) => item.file?.type === ChatFileTypeEnum.image)).toBe(true);
    expect(result.histories[0].value[0]).toMatchObject({ file: { type: ChatFileTypeEnum.image } });
    expect(file.file?.type).toBe(ChatFileTypeEnum.file);
    expect(result.fileContext.resolve(url)?.type).toBe(ChatFileTypeEnum.image);
  });

  it('inherits selected classifications and keeps new child registrations isolated', async () => {
    const url = 'https://files.example.com/opaque';
    const { fileContext } = await prepare([createFile({ url, name: 'attachment' })]);
    const child = await fileContext.derive([url]);
    expect(child.resolve(url)).toBe(fileContext.resolve(url));
    const childUrl = 'https://files.example.com/child-opaque';
    await prepareExternal(child, { url: childUrl });
    expect(child.resolve(childUrl)?.type).toBe(ChatFileTypeEnum.image);
    expect(fileContext.resolve(childUrl)).toBeUndefined();
    expect(axiosHeadMock).toHaveBeenCalledTimes(2);
  });

  it('Child 新外链最多 5 并发，去重保留首个名称且不污染 Parent', async () => {
    const { fileContext } = await prepare();
    const urls = Array.from(
      { length: 8 },
      (_, index) => `https://files.example.com/child-${index}`
    );
    const pending = new Map<string, () => void>();
    let active = 0;
    let peak = 0;
    axiosHeadMock.mockImplementation((url: string) => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve) => {
        pending.set(url, () => {
          active -= 1;
          resolve({ headers: { 'content-type': 'image/png' } });
        });
      });
    });

    const childPromise = fileContext.derive([
      { url: urls[0], name: 'first', type: ChatFileTypeEnum.file },
      { url: `${urls[0]}#duplicate`, name: 'duplicate', type: ChatFileTypeEnum.audio },
      ...urls.slice(1)
    ]);
    try {
      await vi.waitFor(() => expect(pending.size).toBe(5));
      expect(active).toBe(5);
      expect(axiosHeadMock).toHaveBeenCalledTimes(5);
      // 先完成较后的请求，验证空出的槽位能继续准备剩余文件。
      pending.get(urls[4])!();
      await vi.waitFor(() => expect(pending.size).toBe(6));
      expect(active).toBe(5);
      for (const url of urls.slice(0, 4)) pending.get(url)!();
      await vi.waitFor(() => expect(pending.size).toBe(8));
      for (const url of urls.slice(5)) pending.get(url)!();

      const child = await childPromise;
      expect(peak).toBe(5);
      expect(axiosHeadMock).toHaveBeenCalledTimes(8);
      expect(child.resolve(urls[0])).toMatchObject({ name: 'first', type: ChatFileTypeEnum.image });
      expect(child.resolve(`${urls[0]}#duplicate`)).toBe(child.resolve(urls[0]));
      for (const url of urls) {
        expect(child.resolveChatFile(url)?.type).toBe(ChatFileTypeEnum.image);
        expect(fileContext.resolve(url)).toBeUndefined();
      }
    } finally {
      // 断言失败时也释放 HTTP 替身，防止悬挂请求影响后续测例。
      axiosHeadMock.mockResolvedValue({ headers: { 'content-type': 'image/png' } });
      pending.forEach((release) => release());
      await childPromise;
    }
  });

  it.each([0, 1])('truncates query files before probing with limit %s', async (maxFileAmount) => {
    const result = await prepare(
      [
        createFile({ url: 'https://files.example.com/first', name: 'attachment' }),
        createFile({ url: 'https://files.example.com/second', name: 'attachment' })
      ],
      maxFileAmount
    );
    expect(result.query).toHaveLength(maxFileAmount);
    expect(axiosHeadMock).toHaveBeenCalledTimes(maxFileAmount);
  });
});

describe('exportAuthorizedManifest / fromAuthorizedManifest — 未决类型探测与兼容', () => {
  const { unknown, file: legacyFile, document, image, audio, video } = ChatFileTypeEnum;
  const alias = 'v2-R7mQG0Yh2kVxP9Za-200000-4k9LmN2pQrStUvWxYz12Ab';
  const sUrl = `https://files.example.com/api/system/file/d/${alias}`;
  const longUrl = `https://example.com/report?tracking=${'a'.repeat(300)}`;
  const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const pngBuf = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const octet = { headers: { 'content-type': 'application/octet-stream' } };
  const streamOf = (b: Buffer) => ({ status: 200, data: Readable.from([b]), ...octet });
  const roundTrip = (m: AuthorizedFileManifestItem[]) =>
    AuthorizedFileManifestItemSchema.array().parse(JSON.parse(JSON.stringify(m)));
  const exportRt = (p: Omit<Parameters<typeof exportAuthorizedManifest>[0], 'scope'>) =>
    roundTrip(exportAuthorizedManifest({ scope, ...p }));
  const ext = (
    url: string,
    extra: { name?: string; filename?: string; fileType?: ChatFileTypeEnum } = {}
  ): AuthorizedFileManifestItem => ({ sourceType: 'externalHttp', url, ...extra });
  const prepareWith = (p: Partial<Parameters<typeof prepareWorkflowFileContext>[0]>) =>
    prepareWorkflowFileContext({ query: [], histories: [], scope, maxFileAmount: 5, ...p });
  const parseAI = (fileContext: WorkflowFileContext, file: UserChatItemFileItemType) =>
    runWithTestWorkflowContext(
      { checkIsStopping: () => false, mcpClientMemory: {}, fileContext },
      () => parseWorkflowAIInputFiles({ files: [file], maxFileAmount: 5 })
    );
  const limits = { maxFileAmount: 5, maxBytesPerFile: 1e6 };
  const runVarState = (ctx: WorkflowFileContext, file: unknown) =>
    WorkflowVariableState.create({
      ...scope,
      timezone: 'Asia/Shanghai',
      runningAppInfo: { ...scope, teamId: 't', tmbId: 'm', name: 'a' },
      variablesConfig: [{ key: 's', label: 's', description: '', type: VariableInputEnum.file }],
      inputVariables: { s: [file] },
      resolveInputFile: async (f) => (await ctx.register({ file: f, source: 'variable' }))?.modelUrl
    });
  const counts = () => [axiosHeadMock.mock.calls.length, axiosGetMock.mock.calls.length];
  const extOf = resolveFileSourceDeclaredExtension;

  let savedEnv: typeof global.systemInstanceConfig;
  beforeEach(() => {
    savedEnv = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    axiosHeadMock.mockReset();
    axiosGetMock.mockReset();
  });
  afterEach(() => {
    global.systemInstanceConfig = savedEnv;
    vi.restoreAllMocks();
  });

  it('V1/V5/V6: 导出保留无 name 未决外链、过滤非文件对象并维持 strict 拦截', () => {
    const [q, v, i, c] = ['q', 'v', 'i', 'c'].map((k) => `https://cdn.example.com/${k}`);
    expect(
      exportRt({
        query: [createFile({ url: q, name: '报告', type: unknown })],
        variables: {
          unnamed: [{ url: v, type: legacyFile }],
          nonFile: { key: 'region', url: 'https://example.org/service' }
        },
        interruptAnswers: [{ payload: { file: { url: i, type: unknown } } }],
        checkpoint: { saved: { url: c, type: legacyFile } }
      })
    ).toEqual([ext(q, { name: '报告' }), ext(v), ext(i), ext(c)]);
    const key = 'other/stolen.pdf';
    const stolen = { key, type: legacyFile };
    for (const p of [
      ...[legacyFile, unknown].flatMap((type) => [
        { variables: { f: { key, type } } },
        { interruptAnswers: [{ payload: { key, type } }] }
      ]),
      // histories（strict: false）先扫到越权 key 不入表，不掩盖后续 variables（strict: true）fail-fast。
      { histories: [{ obj: ChatRoleEnum.Human, value: [{ file: stolen }] }], variables: { stolen } }
    ])
      expect(() => exportAuthorizedManifest({ scope, ...p })).toThrow('does not belong');
  });

  it.each([undefined, unknown, legacyFile] as const)(
    'V1/V2/V4: fileType=%s 放行探测无后缀 PDF/PNG，恢复增强解析、AI Chat 识别与无名长链 basename',
    async (manifestFileType) => {
      const [p, i, pad] = ['https://a.com/p', 'https://a.com/i', ` ${longUrl} `];
      const isNew = manifestFileType === undefined;
      const type = manifestFileType ?? unknown;
      const base = [
        createFile({ url: p, name: '报告', type }),
        createFile({ url: i, name: '截图', type })
      ];
      axiosHeadMock.mockResolvedValue(octet);
      axiosGetMock.mockImplementation(async (u: string) => streamOf(u === i ? pngBuf : pdfBuf));
      const m = isNew
        ? exportRt({ query: [...base, createFile({ url: longUrl, name: '', type })] })
        : // 带点号别名，核实放行探测仅传 file.name，不被 manifestItem.name 误绕过。
          roundTrip([p, i].map((u) => ext(u, { name: 'a.b', fileType: manifestFileType })));
      const qIn = isNew ? [...base, createFile({ url: pad, name: '', type })] : base;
      const { fileContext: ctx, query } = await prepareWith({ query: qIn, authorizedManifest: m });
      const n = qIn.length;
      expect(counts()).toEqual([n, n]);
      expect(query).toEqual([
        createFile({ url: p, name: '报告', type: document }),
        createFile({ url: i, name: '截图', type: image }),
        ...(isNew ? [createFile({ url: longUrl, name: 'report', type: document })] : [])
      ]);
      expect([ctx.resolve(p), ctx.resolve(i)]).toMatchObject([
        { name: '报告', filename: 'p.pdf', type: document },
        { name: '截图', filename: 'i.png', type: image }
      ]);
      if (!isNew) return;
      const longRef = ctx.resolve(longUrl);
      const baseLong = { name: 'report', filename: 'report.pdf', type: document };
      expect(m).toEqual([ext(p, { name: '报告' }), ext(i, { name: '截图' }), ext(longUrl)]);
      expect(longRef).toEqual({
        ...baseLong,
        modelUrl: longUrl,
        source: { type: 'externalHttp', url: longUrl }
      });
      expect(ctx.resolve(pad)).toBe(longRef);
      expect(await parseAI(ctx, query[2]!.file!)).toEqual([{ ...baseLong, url: longUrl }]);
      const dp = getTestInstanceConfig().providers.documentParse;
      dp.provider = 'customPdf';
      Object.assign(dp.customPdf, { url: 'https://pdf-parser.internal/parse', key: 'k' });
      const post = vi
        .spyOn(axiosWithoutSSRF, 'post')
        .mockResolvedValueOnce({ data: { pages: 1, markdown: '# PDF' } });
      const onPdfParseUsage = vi.fn();
      const { source } = await ctx.getSource(p);
      const { rawText } = await readFileContentBySource({
        teamId: 't',
        tmbId: 'm',
        source,
        customPdfParse: true,
        onPdfParseUsage
      });
      const fn = vi.fn(async (u: string[]) =>
        u.map((url) => ({ name: '报告', url, content: '摘要' }))
      );
      const fmt = await formatAIChatUserQueryWithFiles({ userQuery: query, parseFileFn: fn });
      expect([extOf(source.metadata), rawText, counts()]).toEqual(['pdf', '# PDF', [n, n + 1]]);
      expect([post, onPdfParseUsage].map((s) => s.mock.calls.length)).toEqual([1, 1]);
      expect(fn).toHaveBeenCalledExactlyOnceWith([p, longUrl]);
      expect([
        fmt.some((x) => x.text?.content.includes('摘要')),
        fmt.some((x) => x.file?.url === i)
      ]).toEqual([true, true]);
    }
  );

  it.each([undefined, unknown, legacyFile] as const)(
    'V3/V4: fileType=%s 无 key 本实例短链走本地验签且不提权',
    async (manifestFileType) => {
      getTestInstanceConfig().site.publicUrl = 'https://files.example.com';
      const fn = 'annual-report.pdf';
      const verifySpy = vi.spyOn(s3AccessLinkService, 'verifyDownloadAlias').mockResolvedValue({
        bucketName: S3Buckets.private,
        objectKey: privateKey,
        filename: fn,
        responseContentType: 'application/pdf',
        expiresAt: new Date(Date.now() + 60_000)
      });
      const isNew = manifestFileType === undefined;
      const manifest = isNew
        ? exportRt({ variables: { s: [{ url: sUrl, type: legacyFile }] } })
        : roundTrip([ext(sUrl, { fileType: manifestFileType })]);
      if (isNew) expect(manifest).toEqual([ext(sUrl)]);
      const cases = isNew ? [sUrl, '自定义报告', undefined] : [sUrl];
      const t = manifestFileType ?? legacyFile;
      for (const name of cases) {
        const ctx = fromAuthorizedManifest({ manifest, scope, limits }).fileContext;
        if (name !== undefined) {
          await ctx.register({ file: { url: sUrl, name, type: t }, source: 'variable' });
        } else {
          // 真实变量归一化链路：无 name 短链被 normalizeChatFileStoreValue 补上短链别名后，仍应还原真实文件名。
          const s = await runVarState(ctx, { url: sUrl, type: legacyFile });
          expect(s.getStoreValue('s')).toEqual([{ url: sUrl, name: alias, type: unknown }]);
          expect(await parseAI(ctx, { type: legacyFile, url: sUrl })).toEqual([
            { name: fn, filename: fn, type: document, url: sUrl }
          ]);
        }
        const { source, sourceKind } = await ctx.getSource(sUrl);
        expect(ctx.resolve(sUrl)).toEqual({
          name: name ?? fn,
          filename: fn,
          type: document,
          modelUrl: sUrl,
          source: { type: 'externalHttp', url: sUrl }
        });
        expect([sourceKind, extOf(source.metadata)]).toEqual(['external', 'pdf']);
      }
      expect(verifySpy).toHaveBeenCalledTimes(cases.length);
      expect(verifySpy).toHaveBeenLastCalledWith(alias);
      expect(counts()).toEqual([0, 0]);
    }
  );

  it('已登记私有 chatObject 重登无 key 签名 URL（含空白/fragment/逆序升级/并发竞态）绝不降级', async () => {
    const u = 'https://files.example.com/signed/opaque?sig=1';
    const [pad, frag, id] = [` ${u} `, `${u}#p2`, `chat:${privateKey}`];
    const getPreviewUrl: chatS3SourceModule.S3ChatFilePreviewUrlGetter = async () => u;
    const mkCtx = () => fromAuthorizedManifest({ scope, limits, getPreviewUrl }).fileContext;
    const regKey = (c: WorkflowFileContext) =>
      c.register({ file: { key: privateKey, name: 'report.pdf', type: unknown }, source: 'query' });
    const regUrl = (c: WorkflowFileContext, url: string) =>
      c.register({ file: { url, type: unknown }, source: 'variable' });
    vi.spyOn(global.s3BucketMap[S3Buckets.private].client, 'getObjectMetadata').mockResolvedValue({
      bucket: S3Buckets.private,
      key: privateKey,
      contentLength: 5,
      contentType: 'application/pdf',
      metadata: { originFilename: 'report.pdf' }
    });
    const c1 = mkCtx();
    const p1 = await regKey(c1);
    await runVarState(c1, { url: u, type: legacyFile });
    const [padRef, fragRef] = [await regUrl(c1, pad), await regUrl(c1, frag)];
    const src1 = await c1.getSource(u);
    expect([padRef, fragRef, c1.resolve(pad), c1.resolve(frag)]).toEqual([p1, p1, p1, p1]);
    expect([c1.getIdentity(u), c1.getIdentity(pad)]).toEqual([id, id]);
    expect([src1.sourceKind, src1.source.kind, counts()]).toEqual(['internal', 's3', [0, 0]]);
    // 逆序 url -> key -> url（含 fragment）升级后不回退陈旧 external Ref 且不重复探测。
    axiosHeadMock.mockResolvedValue(octet);
    axiosGetMock.mockImplementation(async () => streamOf(pdfBuf));
    const c2 = mkCtx();
    const extRef = await regUrl(c2, u);
    const p2 = await regKey(c2);
    const [a1, a2] = [await regUrl(c2, u), await regUrl(c2, frag)];
    expect([extRef?.source.type, a1, a2, c2.getIdentity(u)]).toEqual(['externalHttp', p2, p2, id]);
    expect([(await c2.getSource(u)).sourceKind, counts()]).toEqual(['internal', [1, 1]]);
    // 并发竞态：无 key 探测进行中时同 URL 被 key 登记为私有文件，探测返回后不覆写降级。
    let releaseHead!: () => void;
    axiosHeadMock.mockImplementationOnce(() => new Promise((r) => (releaseHead = () => r(octet))));
    const c3 = mkCtx();
    const pending = regUrl(c3, u);
    await vi.waitFor(() => expect(releaseHead).toBeTypeOf('function'));
    const p3 = await regKey(c3);
    releaseHead();
    expect([await pending, c3.resolve(u), c3.getIdentity(u)]).toEqual([p3, p3, id]);
  });

  it('V4: 已决类型往返后短路复用、零外部探测及短路显示名边界', async () => {
    const fns = { [image]: 'a.png', [audio]: 'a.mp3', [video]: 'a.mp4', [document]: 'a.pdf' };
    for (const t of [image, audio, video, document] as const) {
      const filename = fns[t];
      const url = `https://a.com/r-${t}`;
      const m = exportRt({ variables: { f: { url, name: '名', filename, type: t } } });
      const { fileContext: ctx, query } = await prepareWith({
        query: [createFile({ url, name: '名', type: unknown })],
        authorizedManifest: m
      });
      const ref = ctx.resolve(url);
      expect(m).toEqual([ext(url, { name: '名', filename, fileType: t })]);
      expect([counts(), (await ctx.derive([url])).resolve(url)]).toEqual([[0, 0], ref]);
      expect(query).toEqual([createFile({ url, name: '名', type: t })]);
      expect(ref).toMatchObject({ name: '名', filename, type: t });
    }
    // 短路分支：纯空白 manifestItem.name 不吞 file.name；长查询串 URL manifestItem.name 被过滤；纯空白路径段回退 parsedFilename。
    const [u, b] = ['https://a.com/r-doc', 'https://a.com/%20'];
    const e = await prepareWith({
      query: [
        createFile({ url: u, name: '报告.png', type: unknown }),
        createFile({ url: longUrl, name: '', type: unknown }),
        createFile({ url: b, name: '', type: unknown })
      ],
      authorizedManifest: roundTrip([
        ext(u, { name: '   ', fileType: image }),
        ext(longUrl, { name: longUrl, filename: 'report.pdf', fileType: document }),
        ext(b, { filename: 'space.pdf', fileType: document })
      ])
    });
    expect(counts()).toEqual([0, 0]);
    expect(e.query.map((i) => i.file?.name)).toEqual(['报告.png', 'report', 'space.pdf']);
    expect(await parseAI(e.fileContext, e.query[1]!.file!)).toEqual([
      { name: 'report', filename: 'report.pdf', type: document, url: longUrl }
    ]);
  });

  it('V6: 未决在前不覆写且并发单次探测，已决在前短路', async () => {
    const [u1, u2] = ['https://a.com/u', 'https://a.com/r'];
    axiosHeadMock.mockResolvedValue(octet);
    axiosGetMock.mockImplementation(async () => streamOf(pdfBuf));
    const f1 = createFile({ url: u1, name: '报告', type: unknown });
    const query = [f1, f1, createFile({ url: u2, name: '封面', type: image })];
    const hVal = [
      createFile({ url: u1, name: '报告', type: document }),
      createFile({ url: u2, name: '封面', type: unknown })
    ];
    const histories: HistoricalChatItemType[] = [{ obj: ChatRoleEnum.Human, value: hVal }];
    const m = exportRt({ query, histories });
    const r = await prepareWith({ query, authorizedManifest: m, histories });
    const c = r.fileContext;
    expect(m).toEqual([ext(u1, { name: '报告' }), ext(u2, { name: '封面', fileType: image })]);
    expect([counts(), r.query[0]?.file?.type]).toEqual([[1, 1], document]);
    expect([c.resolve(u1)?.filename, c.resolve(u2)?.type]).toEqual(['u.pdf', image]);
  });

  const axErr = <T extends object>(o: T) => ({ isAxiosError: true, ...o });
  it.each([
    ['HEAD 404', 0, axErr({ response: { status: 404 } }), undefined],
    ['HEAD 超时回退 GET 失败', 1, axErr({ code: 'ECONNABORTED' }), axErr({ code: 'ETIMEDOUT' })],
    ['未知二进制字节', 1, octet, streamOf(Buffer.from([0, 1, 2, 3, 255]))]
  ] as const)('V7: 探测 %s 时优雅降级为 unknown', async (_label, expectedGet, headRes, getRes) => {
    if ('isAxiosError' in headRes) axiosHeadMock.mockRejectedValueOnce(headRes);
    else axiosHeadMock.mockResolvedValueOnce(headRes);
    if (getRes && 'isAxiosError' in getRes) axiosGetMock.mockRejectedValueOnce(getRes);
    else if (getRes) axiosGetMock.mockResolvedValueOnce(getRes);
    const url = 'https://a.com/u';
    const query = [createFile({ url, name: '附件', type: unknown })];
    const r = await prepareWith({ query, authorizedManifest: exportRt({ query }) });
    const ref = r.fileContext.resolve(url);
    expect([counts(), r.query]).toEqual([[1, expectedGet], query]);
    expect(ref).toMatchObject({ name: '附件', type: unknown });
    expect(ref?.source).toEqual({ type: 'externalHttp', url });
  });
});

describe('prepareWorkflowFileContext & getSource — expired/missing chat S3 objects', () => {
  const createS3NotFoundError = () =>
    Object.assign(new Error('UnknownError'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 }
    });

  it('rejects current query opaque key with chatFileExpired before creating aliases, while skipping expired history keys', async () => {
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
    const expiredQueryKey =
      'chat/app/app-1/user-1/chat-1/file/11111111111111111111111111111111.docx';
    const expiredHistoryKey =
      'chat/app/app-1/user-1/chat-1/file/22222222222222222222222222222222.pdf';
    const privateBucket = global.s3BucketMap[S3Buckets.private];
    vi.spyOn(privateBucket.client, 'getObjectMetadata').mockRejectedValue(createS3NotFoundError());
    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    const createExternalUrlSpy = vi.spyOn(chatSource, 'createExternalUrl');
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    const getterSpy = vi
      .spyOn(chatS3SourceModule, 'createChatFilePreviewUrlGetter')
      .mockImplementation(actualCreateChatFilePreviewUrlGetter);

    try {
      // 1. 仅历史消息携带已过期附件时，不阻断新轮次文本对话且不写脏别名。
      const historyResult = await prepareWorkflowFileContext({
        query: [{ text: { content: '继续对话' } }],
        histories: [
          {
            obj: ChatRoleEnum.Human,
            value: [
              {
                file: {
                  type: ChatFileTypeEnum.document,
                  name: 'old.pdf',
                  key: expiredHistoryKey,
                  url: ''
                }
              },
              { text: { content: '上一轮消息' } }
            ]
          }
        ],
        scope,
        maxFileAmount: 20
      });
      expect(historyResult.histories).toEqual([
        {
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: '上一轮消息' } }]
        }
      ]);
      expect(createExternalUrlSpy).not.toHaveBeenCalled();

      // 2. 当前 query 携带已过期附件时，快速返回可读过期错误且不写脏别名。
      let caughtError: unknown;
      try {
        await prepareWorkflowFileContext({
          query: [
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'expired.docx',
                key: expiredQueryKey,
                url: ''
              }
            }
          ],
          histories: [],
          scope,
          maxFileAmount: 20
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(UserError);
      expect(caughtError).toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      expect(getErrText(caughtError)).toBe('chat:file_expired_reupload');
      expect(createExternalUrlSpy).not.toHaveBeenCalled();
    } finally {
      getterSpy.mockRestore();
      global.chatBucket = originalChatBucket;
    }
  });

  it('batches history signing across prepareWorkflowFileContext and addPreviewUrlToChatItems while filtering unauthorized keys before S3/DB I/O', async () => {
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

    const humanKeys = Array.from(
      { length: 4 },
      (_, index) => `chat/app/app-1/user-1/chat-1/file/${String(index + 1).repeat(32)}.pdf`
    );
    const aiOnlyKeys = Array.from(
      { length: 2 },
      (_, index) => `chat/app/app-1/user-1/chat-1/file/${String(index + 5).repeat(32)}.pdf`
    );
    const expiredKey = 'chat/app/app-1/user-1/chat-1/file/77777777777777777777777777777777.pdf';
    const unauthorizedKey =
      'chat/app/app-1/user-1/other-chat/file/88888888888888888888888888888888.pdf';

    const savedPublicUrl = getTestInstanceConfig().site.publicUrl;
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';

    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const headSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockImplementation(async ({ key }) => {
        if (key === expiredKey) {
          throw createS3NotFoundError();
        }
        return {
          bucket: S3Buckets.private,
          key,
          contentLength: 64,
          contentType: 'application/pdf',
          metadata: { originFilename: encodeURIComponent(`origin-${key.slice(-8)}`) }
        };
      });
    const findAliasSpy = vi.spyOn(s3DownloadAliasService, 'findByAliasKeysWithServerTime');
    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    chatSource.createExternalUrl = S3BaseBucket.prototype.createExternalUrl.bind(chatSource);
    chatSource.createExternalUrls = S3BaseBucket.prototype.createExternalUrls.bind(chatSource);
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    const getterSpy = vi
      .spyOn(chatS3SourceModule, 'createChatFilePreviewUrlGetter')
      .mockImplementation(actualCreateChatFilePreviewUrlGetter);

    try {
      const histories: HistoricalChatItemType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            ...humanKeys.map((key, index) => ({
              file: {
                type: ChatFileTypeEnum.document,
                name: `h-${index}.pdf`,
                key,
                url: ''
              }
            })),
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'expired.pdf',
                key: expiredKey,
                url: ''
              }
            },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'forbidden.pdf',
                key: unauthorizedKey,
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
                  // 复用 Human.file 中已缓存的 key，不应再次查库
                  {
                    type: 'file_url',
                    key: humanKeys[0]!,
                    name: 'h-0.pdf',
                    url: 'https://old/0',
                    fileType: ChatFileTypeEnum.document
                  },
                  ...aiOnlyKeys.map((key, index) => ({
                    type: 'file_url' as const,
                    key,
                    name: `ai-${index}.pdf`,
                    url: `https://old/ai-${index}`,
                    fileType: ChatFileTypeEnum.document as const
                  })),
                  {
                    type: 'file_url',
                    key: unauthorizedKey,
                    name: 'forbidden.pdf',
                    url: 'https://old/forbidden',
                    fileType: ChatFileTypeEnum.document
                  },
                  { type: 'text', text: 'done' }
                ]
              },
              text: { content: 'answer' }
            }
          ]
        }
      ];

      // 1. prepareWorkflowFileContext 批量签发 Human 历史中的 4 个有效文件（仅 1 次批量查库），过滤越权与过期 key。
      const { getPreviewUrl, histories: preparedHistories } = await prepareWorkflowFileContext({
        query: [{ text: { content: 'follow up' } }],
        histories,
        scope,
        maxFileAmount: 20
      });

      expect(findAliasSpy).toHaveBeenCalledTimes(1);
      expect(findAliasSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(4);
      expect(headSpy.mock.calls.map(([arg]) => arg.key)).not.toContain(unauthorizedKey);

      // 2. 模拟 dispatch/index.ts 的 getHistoryPreviewUrl 包装并透传 preload，复用缓存并批量签发新增 2 个 AI 文件。
      findAliasSpy.mockClear();
      const getHistoryPreviewUrl: ChatFilePreviewUrlGetter = async (key: string) => {
        try {
          return await getPreviewUrl(key);
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
        }
      };
      if (getPreviewUrl.preload) {
        getHistoryPreviewUrl.preload = (items) =>
          getPreviewUrl.preload!(items.map(({ key }) => ({ key })));
      }

      const runtimeHistories = await addPreviewUrlToChatItems({
        histories: preparedHistories,
        type: 'chatFlow',
        getPreviewUrl: getHistoryPreviewUrl
      });

      expect(findAliasSpy).toHaveBeenCalledTimes(1);
      expect(findAliasSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(2);
      expect(headSpy.mock.calls.map(([arg]) => arg.key)).not.toContain(unauthorizedKey);

      const aiItem = runtimeHistories[1];
      expect(aiItem?.obj).toBe(ChatRoleEnum.AI);
      if (aiItem?.obj === ChatRoleEnum.AI) {
        const content = aiItem.value[0]?.inputContext?.content;
        expect(Array.isArray(content)).toBe(true);
        if (Array.isArray(content)) {
          expect(content).toHaveLength(4);
          expect(content.every((part) => !('key' in part) || part.key !== unauthorizedKey)).toBe(
            true
          );
        }
      }
    } finally {
      getTestInstanceConfig().site.publicUrl = savedPublicUrl;
      headSpy.mockRestore();
      findAliasSpy.mockRestore();
      getterSpy.mockRestore();
      global.chatBucket = originalChatBucket;
    }
  });

  it('maps S3 404 from getObjectMetadata and downloadObject inside getSource to chatFileExpired', async () => {
    const objectKey = 'chat/app/app-1/user-1/chat-1/legacy-report.docx';
    const { fileContext, query } = await prepareWorkflowFileContext({
      query: [
        {
          file: {
            type: ChatFileTypeEnum.document,
            name: 'legacy-report.docx',
            key: objectKey,
            url: ''
          }
        }
      ],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl: async () => 'https://files.example.com/signed/legacy-report.docx'
    });
    const privateBucket = global.s3BucketMap[S3Buckets.private];

    const headSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockRejectedValueOnce(createS3NotFoundError());
    await expect(fileContext.getSource(query[0]!.file!.url)).rejects.toMatchObject({
      name: 'UserError',
      message: ChatErrEnum.chatFileExpired
    });

    headSpy.mockResolvedValueOnce({
      bucket: S3Buckets.private,
      key: objectKey,
      contentLength: 16,
      contentType: 'application/octet-stream',
      metadata: {}
    });
    const downloadSpy = vi
      .spyOn(privateBucket.client, 'downloadObject')
      .mockRejectedValueOnce(createS3NotFoundError());
    const { source } = await fileContext.getSource(query[0]!.file!.url);
    await expect(
      source.materialize({ signal: new AbortController().signal })
    ).rejects.toMatchObject({
      name: 'UserError',
      message: ChatErrEnum.chatFileExpired
    });

    headSpy.mockRestore();
    downloadSpy.mockRestore();
  });

  it('两轮变量保存冷读回归与私有 S3 无后缀前置 Range 探测：均直接带 pdf 进增强解析且 0 Worker', async () => {
    const savedConfig = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    Object.assign(getTestInstanceConfig().providers.documentParse.customPdf, {
      url: 'http://custom-pdf.test/parse'
    });
    getTestInstanceConfig().providers.documentParse.provider = 'customPdf';
    const postSpy = vi
      .spyOn(axiosWithoutSSRF, 'post')
      .mockResolvedValue({ data: { pages: 1, markdown: 'enhanced-pdf-ok' } });
    const pdfBuf = Buffer.concat([Buffer.from('%PDF-1.7\n1 0 obj\n'), Buffer.alloc(16384, 0x20)]);
    const oct = { 'content-type': 'application/octet-stream' };
    const pdfUrl = 'https://cdn.example.com/opaque-manual';
    const mountPdfUrl = (headHeaders: Record<string, string>) => {
      axiosHeadMock
        .mockReset()
        .mockResolvedValue({ status: 200, headers: headHeaders, data: Readable.from([]) });
      axiosGetMock.mockReset().mockImplementation(async (_u, cfg) => {
        const ranged = Boolean(cfg?.headers?.Range);
        return {
          status: ranged ? 206 : 200,
          headers: ranged ? { ...oct, 'content-range': `bytes 0-8191/${pdfBuf.length}` } : oct,
          data: Readable.from([ranged ? pdfBuf.subarray(0, 8192) : pdfBuf])
        };
      });
    };
    const countGets = () => {
      const probe = axiosGetMock.mock.calls.filter(([, c]) => Boolean(c?.headers?.Range)).length;
      return [axiosHeadMock.mock.calls.length, probe, axiosGetMock.mock.calls.length - probe];
    };
    const readPdf = async (fc: WorkflowFileContext, target: string) => {
      const { source } = await fc.getSource(target);
      return readFileContentBySource({
        teamId: 'team-1',
        tmbId: 'tmb-1',
        source,
        customPdfParse: true
      });
    };

    try {
      const prepPdf = (type: ChatFileTypeEnum) =>
        prepareWorkflowFileContext({
          query: [{ file: { type, name: 'manual', url: pdfUrl } }],
          histories: [],
          scope,
          maxFileAmount: 10,
          maxBytesPerFile: 1 << 20
        });
      // Round 1（unknown）→ 登记探测 pdf，解析 0 额外探测直进 customPdf；
      // Round 2a（冷缓存 document+manual）→ 前置 ≤8 KiB 探测直进 customPdf；
      // Round 2b（HEAD 带 report.pdf）→ 0 探测 GET 直进 customPdf。
      for (const [type, headH, expectedCounts] of [
        [ChatFileTypeEnum.unknown, oct, [1, 1, 1]],
        [ChatFileTypeEnum.document, oct, [1, 1, 1]],
        [
          ChatFileTypeEnum.document,
          { ...oct, 'content-disposition': 'attachment; filename="report.pdf"' },
          [1, 0, 1]
        ]
      ] as const) {
        postSpy.mockClear();
        mountPdfUrl(headH);
        const { fileContext: fc } = await prepPdf(type);
        expect((await readPdf(fc, pdfUrl)).rawText).toBe('enhanced-pdf-ok');
        expect([countGets(), postSpy.mock.calls.length]).toEqual([expectedCounts, 1]);
      }

      // 3 级文件名优先级：显示名有效后缀 > URL 有效后缀 > 伪后缀/裸名（0 探测）。
      axiosHeadMock.mockReset();
      axiosGetMock.mockReset();
      for (const [name, url, expected] of [
        ['spec.pdf', 'https://cdn.example.com/other.docx', 'spec.pdf'],
        ['1. 需求说明书', 'https://cdn.example.com/report.pdf', 'report.pdf'],
        ['manual', 'https://cdn.example.com/report.docx?filename=manual', 'report.docx']
      ]) {
        const { fileContext: fc } = await prepareWorkflowFileContext({
          query: [{ file: { type: ChatFileTypeEnum.document, name, url } }],
          histories: [],
          scope,
          maxFileAmount: 5
        });
        expect((await fc.getSource(url)).source.metadata.filename).toBe(expected);
      }
      expect(axiosHeadMock).not.toHaveBeenCalled();

      // 私有 S3 无后缀 PDF：getSource 透传 Range 0-8191 前置探测，直进 customPdf。
      postSpy.mockClear();
      const s3Key = 'chat/app/app-1/user-1/chat-1/opaque-s3';
      const { fileContext: s3Ctx, query: s3Q } = await prepareWorkflowFileContext({
        query: [{ file: { type: ChatFileTypeEnum.document, name: 'manual', key: s3Key, url: '' } }],
        histories: [],
        scope,
        maxFileAmount: 10,
        getPreviewUrl: async () => 'https://files.example.com/signed/opaque-s3'
      });
      const privateBucket = global.s3BucketMap[S3Buckets.private];
      const metaSpy = vi.spyOn(privateBucket.client, 'getObjectMetadata').mockResolvedValueOnce({
        bucket: S3Buckets.private,
        key: s3Key,
        contentLength: pdfBuf.length,
        contentType: 'application/octet-stream',
        metadata: {}
      });
      const dlSpy = vi
        .spyOn(privateBucket.client, 'downloadObject')
        .mockImplementation(async ({ range }) => ({
          bucket: S3Buckets.private,
          key: s3Key,
          body: Readable.from([range ? pdfBuf.subarray(range.start, range.end + 1) : pdfBuf])
        }));
      try {
        await expect(readPdf(s3Ctx, s3Q[0]!.file!.url)).resolves.toMatchObject({
          rawText: 'enhanced-pdf-ok'
        });
        expect(dlSpy.mock.calls.map(([p]) => p.range)).toEqual([
          { start: 0, end: 8191 },
          undefined
        ]);
        expect(postSpy).toHaveBeenCalledTimes(1);
      } finally {
        metaSpy.mockRestore();
        dlSpy.mockRestore();
      }

      // 302→/objects/b03d.bin（含根路径）对称守卫：纯文本成功按 txt 解析；随机二进制/>8 KiB 截断 ZIP/OLE2 均前置拦截(0 fullGet/0 Worker)；显式 archive.bin 仍报不支持。
      const binUrl = 'https://cdn.example.com/objects/b03d.bin';
      const mountBinUrl = (buf: Buffer) => {
        axiosHeadMock.mockReset().mockImplementation(async () => ({
          status: 200,
          headers: oct,
          data: Readable.from([]),
          config: { url: binUrl }
        }));
        axiosGetMock.mockReset().mockImplementation(async (_u, cfg) => {
          const ranged = Boolean(cfg?.headers?.Range);
          const partial = ranged && buf.length > 8192;
          return {
            status: partial ? 206 : 200,
            headers: partial ? { ...oct, 'content-range': `bytes 0-8191/${buf.length}` } : oct,
            data: Readable.from([ranged ? buf.subarray(0, 8192) : buf]),
            config: { url: binUrl }
          };
        });
      };
      const readUnknown = async (url: string, name: string) => {
        const { fileContext: fc } = await prepareWorkflowFileContext({
          query: [{ file: { type: ChatFileTypeEnum.unknown, name, url } }],
          histories: [],
          scope,
          maxFileAmount: 5
        });
        return readPdf(fc, url);
      };
      const workerSpy = vi
        .spyOn(workerFn, 'readRawContentFromSource')
        .mockImplementation(async ({ source, extension }) => {
          const mat = await source.materialize({ signal: new AbortController().signal });
          if (extension === 'csv')
            return readCsvRawText({ buffer: mat.buffer, encoding: 'utf-8', extension: 'csv' });
          if (extension !== 'txt') throw new Error(`Unsupported extension: ${extension}`);
          const text = mat.buffer.toString('utf8');
          return { rawText: text, formatText: text };
        });
      try {
        const bigZip = createFastZipBuffer([
          { path: 'p/b', content: Buffer.alloc(12288, 0x61), compression: 'STORE' },
          { path: 'word/document.xml', content: '<w/>', compression: 'STORE' }
        ]);
        const oleDoc = (await createAnydocFixture('doc')).buffer;
        const rejectPayloads = [Buffer.from([0, 1, 2, 3, 255]), bigZip, oleDoc];
        for (const [targetUrl, name] of [
          ['https://cdn.example.com/file/123', '123'],
          ['https://cdn.example.com/', '']
        ] as const) {
          workerSpy.mockClear();
          mountBinUrl(Buffer.from('plain text body\n', 'utf8'));
          expect((await readUnknown(targetUrl, name)).rawText).toBe('plain text body\n');
          expect([workerSpy.mock.calls.length, countGets()[2]]).toEqual([1, 1]);
          for (const payload of rejectPayloads) {
            workerSpy.mockClear();
            mountBinUrl(payload);
            await expect(readUnknown(targetUrl, name)).rejects.toThrow(
              'Unable to determine a supported file extension'
            );
            expect([workerSpy.mock.calls.length, countGets()[2]]).toEqual([0, 0]);
          }
        }
        workerSpy.mockClear();
        mountBinUrl(Buffer.from('plain text body\n', 'utf8'));
        await expect(
          readUnknown('https://cdn.example.com/file/123', 'archive.bin')
        ).rejects.toThrow('Unsupported extension: bin');

        // 工作流入口：CD/query 含不透明 attachment.bin 与具体 /objects/report.{json,csv,pdf} 时优先具体后缀、0 探测 GET。
        const readMask = () => readUnknown('https://cdn.example.com/file/123', '123');
        for (const byCd of [true, false]) {
          const mount = (ext: 'json' | 'csv' | 'pdf') => {
            postSpy.mockClear();
            workerSpy.mockClear();
            const url = `https://cdn.example.com/objects/report.${ext}${byCd ? '' : '?filename=attachment.bin'}`;
            const headers = byCd
              ? { ...oct, 'content-disposition': 'attachment; filename="attachment.bin"' }
              : oct;
            const body =
              ext === 'pdf' ? pdfBuf : Buffer.from(ext === 'csv' ? 'q,a\nQ1,A1\n' : '{}');
            const mk = (b?: Buffer) => async () => ({
              status: 200,
              headers,
              data: Readable.from(b ? [b] : []),
              config: { url }
            });
            axiosHeadMock.mockReset().mockImplementation(mk());
            axiosGetMock.mockReset().mockImplementation(mk(body));
          };
          mount('json');
          await expect(readMask()).rejects.toThrow('Unsupported extension: json');
          expect(countGets()[1]).toBe(0);
          mount('csv');
          const csvRes = await readMask();
          expect([csvRes.rawText, countGets().slice(1), workerSpy.mock.calls.length]).toEqual([
            expect.stringContaining('| q | a |'),
            [0, 1],
            1
          ]);
          mount('pdf');
          const pdfRes = await readMask();
          expect([
            pdfRes.rawText,
            countGets().slice(1),
            postSpy.mock.calls.length,
            workerSpy.mock.calls.length
          ]).toEqual(['enhanced-pdf-ok', [0, 1], 1, 0]);
        }
      } finally {
        workerSpy.mockRestore();
      }
    } finally {
      postSpy.mockRestore();
      global.systemInstanceConfig = savedConfig;
    }
  });
});
