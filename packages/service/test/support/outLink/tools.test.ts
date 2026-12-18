import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { OutLinkRepository } from '@fastgpt/dal/db/repos/outLink/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { PRIVATE_URL_TEXT } from '@fastgpt/global/common/system/network';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  addOutLinkUsage,
  citeOutLinkQuery,
  composeOutLinkQuery,
  createOutLinkFileLimitStream,
  pushResult2Remote,
  uploadOutLinkFile
} from '@fastgpt/service/support/outLink/tools';
import { resetDalRepoOverrides } from '../../utils/dalRepoMock';

const { uploadChatFile, outLinkRepoOverrides, axiosMock, loggerError } = vi.hoisted(() => ({
  uploadChatFile: vi.fn(),
  outLinkRepoOverrides: {} as Partial<OutLinkRepository>,
  axiosMock: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OutLinkRepository',
    overrides: outLinkRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({ uploadChatFile })
}));

vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: axiosMock
}));

vi.mock('@fastgpt/service/common/system/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/constants')>()),
  FastGPTProUrl: 'https://pro.example.com/api'
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: loggerError
  })
}));

describe('outLink query composition', () => {
  const parentFile = {
    type: ChatFileTypeEnum.image,
    name: 'parent.png',
    url: 'https://example.com/parent.png'
  };
  const currentFile = {
    type: ChatFileTypeEnum.file,
    name: 'current.txt',
    url: 'https://example.com/current.txt'
  };

  it('composes one text item followed by files in query order', () => {
    expect(
      composeOutLinkQuery(
        citeOutLinkQuery([{ text: { content: 'parent' } }, { file: parentFile }]),
        [{ text: { content: 'current' } }, { file: currentFile }]
      )
    ).toEqual([
      { text: { content: '<Cite>parent</Cite>\ncurrent' } },
      { file: parentFile },
      { file: currentFile }
    ]);
  });
});

describe('createOutLinkFileLimitStream', () => {
  it('allows content whose size equals the limit', async () => {
    const source = Readable.from([Buffer.from('123'), Buffer.from('45')]);

    const result = await buffer(createOutLinkFileLimitStream({ source, maxBytes: 5 }));

    expect(result.toString()).toBe('12345');
  });

  it('destroys the source and throws a stable error when content exceeds the limit', async () => {
    let sourceClosed = false;
    const source = Readable.from(
      (async function* () {
        try {
          yield Buffer.from('123');
          yield Buffer.from('456');
        } finally {
          sourceClosed = true;
        }
      })()
    );

    await expect(
      buffer(createOutLinkFileLimitStream({ source, maxBytes: 5 }))
    ).rejects.toMatchObject({
      name: 'OutLinkFileSizeExceededError',
      maxBytes: 5
    });
    expect(sourceClosed).toBe(true);
    expect(source.destroyed).toBe(true);
  });

  it('destroys a stalled source when the timeout is reached', async () => {
    const source = new Readable({ read() {} });

    await expect(
      buffer(createOutLinkFileLimitStream({ source, maxBytes: 10, timeoutMs: 10 }))
    ).rejects.toThrow('OutLink file download timeout');
    expect(source.destroyed).toBe(true);
  });
});

describe('uploadOutLinkFile', () => {
  it('uploads a bounded stream and rejects its declared oversize before S3', async () => {
    uploadChatFile.mockImplementation(async ({ body }: { body: Readable }) => ({
      key: (await buffer(body)).toString()
    }));

    await expect(
      uploadOutLinkFile({
        source: Readable.from(['file']),
        maxBytes: 4,
        appId: '507f1f77bcf86cd799439011',
        chatId: 'chat',
        userId: 'user',
        filename: 'file.txt'
      })
    ).resolves.toEqual({ key: 'file' });
    await expect(
      uploadOutLinkFile({
        source: Readable.from(['ignored']),
        contentLength: 5,
        maxBytes: 4,
        appId: '507f1f77bcf86cd799439011',
        chatId: 'chat',
        userId: 'user',
        filename: 'file.txt'
      })
    ).rejects.toMatchObject({ name: 'OutLinkFileSizeExceededError' });
    expect(uploadChatFile).toHaveBeenCalledTimes(1);
  });
});

describe('addOutLinkUsage', () => {
  const incrementUsagePointsByShareId = vi.fn<OutLinkRepository['incrementUsagePointsByShareId']>();

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(outLinkRepoOverrides);
    outLinkRepoOverrides.incrementUsagePointsByShareId = incrementUsagePointsByShareId;
  });

  it('swallows ordinary persistence errors when called without a transaction', async () => {
    incrementUsagePointsByShareId.mockRejectedValueOnce(new Error('transient write failure'));

    await expect(addOutLinkUsage({ shareId: 'share-1', totalPoints: 3 })).resolves.toBeUndefined();
    expect(incrementUsagePointsByShareId).toHaveBeenCalledWith({
      shareId: 'share-1',
      delta: 3,
      tx: undefined
    });
  });

  it('rethrows DbTransactionOutcomeUnknownError even without an explicit transaction', async () => {
    const unknownError = new DbTransactionOutcomeUnknownError(new Error('commit uncertain'));
    incrementUsagePointsByShareId.mockRejectedValueOnce(unknownError);

    await expect(addOutLinkUsage({ shareId: 'share-1', totalPoints: 3 })).rejects.toBe(
      unknownError
    );
  });

  it('rethrows errors when running inside a transaction', async () => {
    const txError = new Error('write conflict inside tx');
    incrementUsagePointsByShareId.mockRejectedValueOnce(txError);

    await expect(
      runInTransaction(async (tx) => {
        await addOutLinkUsage({ shareId: 'share-1', totalPoints: 5, tx });
      })
    ).rejects.toBe(txError);
  });
});

describe('pushResult2Remote', () => {
  const findHookUrlByShareId = vi.fn<OutLinkRepository['findHookUrlByShareId']>();

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(outLinkRepoOverrides);
    outLinkRepoOverrides.findHookUrlByShareId = findHookUrlByShareId;
  });

  const runWithoutUnhandledRejection = async (fn: () => Promise<void>) => {
    const unhandledReasons: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      await fn();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
    return unhandledReasons;
  };

  it('catches and logs SSRF rejection from axios without emitting unhandledRejection', async () => {
    const ssrfError = new Error(PRIVATE_URL_TEXT);
    findHookUrlByShareId.mockResolvedValueOnce('http://[fe80::1]');
    axiosMock.mockRejectedValueOnce(ssrfError);

    const unhandledReasons = await runWithoutUnhandledRejection(async () => {
      await expect(
        pushResult2Remote({
          shareId: 'share-ssrf',
          chatId: 'chat-1',
          outLinkUid: 'uid-1',
          appName: 'DemoApp',
          flowResponses: []
        })
      ).resolves.toBeUndefined();
    });

    expect(unhandledReasons).toEqual([]);
    expect(axiosMock).toHaveBeenCalledTimes(1);
    expect(loggerError).toHaveBeenCalledWith('Failed to push outlink result to remote hook', {
      shareId: 'share-ssrf',
      error: {
        name: 'HttpRequestError',
        message: 'HTTP request failed'
      }
    });
  });

  it('catches HTTP 500 AxiosError without unhandledRejection and strips sensitive request/response fields', async () => {
    const token = 'synthetic-outlink-secret-token';
    const workflowSecret = 'synthetic-workflow-response-secret';
    const cookieSecret = 'session=synthetic-cookie-secret';
    const upstreamBodySecret = 'synthetic-upstream-error-body';
    const config = {
      method: 'post',
      baseURL: 'https://hook.example.com',
      url: '/shareAuth/finish',
      headers: new AxiosHeaders({ Authorization: `Bearer ${token}` }),
      data: JSON.stringify({
        token,
        appName: 'DemoApp',
        responseData: [{ textOutput: workflowSecret }],
        chatId: 'chat-500'
      })
    };
    const response = {
      status: 500,
      statusText: 'Internal Server Error',
      headers: { 'set-cookie': [cookieSecret] },
      config,
      data: { error: upstreamBodySecret }
    };
    const httpError = new AxiosError(
      `Request failed with status code 500: ${upstreamBodySecret}`,
      'ERR_BAD_RESPONSE',
      config,
      { _header: `POST /shareAuth/finish\r\nAuthorization: Bearer ${token}` },
      response
    );
    findHookUrlByShareId.mockResolvedValueOnce('https://hook.example.com');
    axiosMock.mockRejectedValueOnce(httpError);

    const unhandledReasons = await runWithoutUnhandledRejection(async () => {
      await expect(
        pushResult2Remote({
          shareId: 'share-http-500',
          chatId: 'chat-500',
          outLinkUid: token,
          appName: 'DemoApp',
          flowResponses: []
        })
      ).resolves.toBeUndefined();
    });

    expect(unhandledReasons).toEqual([]);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError).toHaveBeenCalledWith('Failed to push outlink result to remote hook', {
      shareId: 'share-http-500',
      error: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ERR_BAD_RESPONSE',
        status: 500
      }
    });
    const serializedLog = JSON.stringify(loggerError.mock.calls);
    for (const secret of [
      token,
      workflowSecret,
      cookieSecret,
      upstreamBodySecret,
      'set-cookie',
      'Authorization',
      '"config":',
      '"response":'
    ]) {
      expect(serializedLog).not.toContain(secret);
    }
  });

  it('catches network AxiosError without unhandledRejection and logs only safe code', async () => {
    const token = 'synthetic-network-secret-token';
    const config = {
      method: 'post',
      baseURL: 'https://hook.example.com',
      url: '/shareAuth/finish',
      headers: new AxiosHeaders(),
      data: JSON.stringify({ token, chatId: 'chat-2' })
    };
    const networkError = new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED', config);
    findHookUrlByShareId.mockResolvedValueOnce('https://hook.example.com');
    axiosMock.mockRejectedValueOnce(networkError);

    const unhandledReasons = await runWithoutUnhandledRejection(async () => {
      await expect(
        pushResult2Remote({
          shareId: 'share-net',
          chatId: 'chat-2',
          outLinkUid: token,
          appName: 'DemoApp'
        })
      ).resolves.toBeUndefined();
    });

    expect(unhandledReasons).toEqual([]);
    expect(loggerError).toHaveBeenCalledWith('Failed to push outlink result to remote hook', {
      shareId: 'share-net',
      error: {
        name: 'HttpRequestError',
        message: 'HTTP request failed',
        code: 'ECONNREFUSED'
      }
    });
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain(token);
  });

  it('posts finish payload when hookUrl is configured', async () => {
    findHookUrlByShareId.mockResolvedValueOnce('https://hook.example.com');
    axiosMock.mockResolvedValueOnce({ status: 200 });

    await expect(
      pushResult2Remote({
        shareId: 'share-ok',
        chatId: 'chat-3',
        outLinkUid: 'uid-3',
        appName: 'DemoApp',
        flowResponses: []
      })
    ).resolves.toBeUndefined();

    expect(axiosMock).toHaveBeenCalledWith({
      method: 'post',
      baseURL: 'https://hook.example.com',
      url: '/shareAuth/finish',
      data: {
        token: 'uid-3',
        appName: 'DemoApp',
        responseData: [],
        chatId: 'chat-3'
      }
    });
    expect(loggerError).not.toHaveBeenCalled();
  });

  it('skips posting when hookUrl is empty', async () => {
    findHookUrlByShareId.mockResolvedValueOnce('');

    await expect(
      pushResult2Remote({
        shareId: 'share-empty',
        chatId: 'chat-4',
        outLinkUid: 'uid-4',
        appName: 'DemoApp'
      })
    ).resolves.toBeUndefined();

    expect(axiosMock).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();
  });
});
