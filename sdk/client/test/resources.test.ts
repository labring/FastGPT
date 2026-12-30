import { describe, expect, it } from 'vitest';
import { FastGPT } from '../src/index';
import type { DatasetsSearchRes } from '../src/generated/types';
import { parseJsonRecord } from './testUtils';

describe('Generated Domain Resources End-to-End Transport Coverage', () => {
  it('handles rawJson completionsV2 vs SSE completionsV2Stream dual-mode methods', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-app-key',
      fetch: async (_url, init) => {
        const parsedBody = parseJsonRecord(init?.body);
        capturedBodies.push(parsedBody);

        if (parsedBody.stream === true) {
          const encoder = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"流式回复"}}]}\n\ndata: [DONE]\n\n'
                )
              );
              controller.close();
            }
          });
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          });
        }

        // /v2/chat/completions 非流式直接返回顶层对象而非 NextAPI envelope
        return new Response(
          JSON.stringify({
            id: 'cmpl-1',
            choices: [{ index: 0, message: { role: 'assistant', content: '同步回复' } }]
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }
    });

    const syncRes = await client.chat.completionsV2({
      chatId: 'c-1',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(capturedBodies[0]?.stream).toBe(false);
    expect(syncRes).toMatchObject({ id: 'cmpl-1' });

    const stream = await client.chat.completionsV2Stream({
      chatId: 'c-1',
      messages: [{ role: 'user', content: '你好' }]
    });
    expect(capturedBodies[1]?.stream).toBe(true);
    await expect(stream.finalText()).resolves.toBe('流式回复');
  });

  it('encodes fileAndJsonData multipart uploads, query params, binary ArrayBuffer downloads, JSON search, and void responses', async () => {
    const requests: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: BodyInit | null | undefined;
    }> = [];

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      defaultAppId: '68ad85a7463006c963799a05',
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
          body: init?.body
        });

        if (url.includes('/core/dataset/collection/batchDownload')) {
          return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
            status: 200,
            headers: { 'content-type': 'application/zip' }
          });
        }

        if (url.endsWith('/core/chat/history/markRead')) {
          return new Response(
            JSON.stringify({ code: 200, statusText: '', message: '', data: null }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' }
            }
          );
        }

        if (url.endsWith('/core/app/logs/search')) {
          return new Response(
            JSON.stringify({
              code: 200,
              statusText: '',
              message: '',
              data: { list: [] }
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' }
            }
          );
        }

        return new Response(
          JSON.stringify({
            code: 200,
            statusText: '',
            message: '',
            data: { collectionId: 'col-1', results: { insertLen: 1 } }
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }
    });

    // 1. Multipart fileAndJsonData 模式（datasets.collections.createByLocalFile）
    await client.datasets.collections.createByLocalFile({
      datasetId: '68ad85a7463006c963799a01',
      trainingType: 'chunk',
      file: {
        data: '# Markdown Doc',
        filename: 'readme.md',
        contentType: 'text/markdown'
      }
    });
    const mpJsonForm = requests[0]?.body as FormData;
    expect(mpJsonForm).toBeInstanceOf(FormData);
    expect(mpJsonForm.get('file')).toBeInstanceOf(Blob);
    expect(JSON.parse(String(mpJsonForm.get('data')))).toEqual({
      datasetId: '68ad85a7463006c963799a01',
      trainingType: 'chunk'
    });

    // 2. Binary ArrayBuffer 下载 + Query 参数（datasets.collections.batchDownload）
    const zipBuf = await client.datasets.collections.batchDownload({
      ticket: 'archive-ticket-123'
    });
    expect(requests[1]?.method).toBe('GET');
    expect(requests[1]?.url).toBe(
      'https://api.example.com/api/core/dataset/collection/batchDownload?ticket=archive-ticket-123'
    );
    expect(zipBuf).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(zipBuf))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // 3. Void 响应（chat.histories.markRead）
    const voidRes = await client.chat.histories.markRead({ chatId: 'chat-1' });
    expect(voidRes).toBeUndefined();

    // 4. Cursor JSON 列表查询 + defaultAppId 自动注入（apps.logs.search）
    const logsRes = await client.apps.logs.search({
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z'
    });
    expect(logsRes.list).toEqual([]);
    expect(JSON.parse(String(requests[3]?.body))).toMatchObject({
      appId: '68ad85a7463006c963799a05',
      dateStart: '2026-01-01T00:00:00Z'
    });
  });

  it('enforces required-alternative and mutually exclusive branches on datasets.collections.delete/update and sends body.id', async () => {
    const captured: Array<{ url: string; body: unknown }> = [];
    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      fetch: async (input, init) => {
        captured.push({
          url: String(input),
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        });
        return new Response(
          JSON.stringify({ code: 200, statusText: '', message: '', data: null }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }
    });

    // 合法的三种删除定位分支均通过类型检查，且 body.id 通过 JSON 请求体发送（不再落到已废弃的 query.id）
    await client.datasets.collections.delete({ id: 'col-1' });
    await client.datasets.collections.delete({ collectionIds: ['col-1', 'col-2'] });
    await client.datasets.collections.delete({ datasetId: 'ds-1', apiFileIds: ['ext-1'] });

    // update 的两个互斥分支（id vs datasetId + externalFileId）
    await client.datasets.collections.update({ id: 'col-1', name: 'renamed' });
    await client.datasets.collections.update({
      datasetId: 'ds-1',
      externalFileId: 'ext-1',
      name: 'renamed-ext'
    });

    expect(new URL(captured[0]!.url).searchParams.has('id')).toBe(false);
    expect(captured[0]?.body).toEqual({ id: 'col-1' });
    expect(captured[1]?.body).toEqual({ collectionIds: ['col-1', 'col-2'] });
    expect(captured[2]?.body).toEqual({ datasetId: 'ds-1', apiFileIds: ['ext-1'] });
    expect(captured[3]?.body).toEqual({ id: 'col-1', name: 'renamed' });
    expect(captured[4]?.body).toEqual({
      datasetId: 'ds-1',
      externalFileId: 'ext-1',
      name: 'renamed-ext'
    });

    // 编译期负例守卫：非法空调用、残缺组合与互斥分支混用必须被 TypeScript 拒绝
    const _compileTimeNegativeChecks = () => {
      // @ts-expect-error delete() 缺少必填定位分支
      void client.datasets.collections.delete();
      // @ts-expect-error 空对象不满足任意删除定位分支
      void client.datasets.collections.delete({});
      // @ts-expect-error 仅传 datasetId 缺少配套 apiFileIds
      void client.datasets.collections.delete({ datasetId: 'ds-1' });
      // @ts-expect-error 混用互斥分支 id 与 collectionIds
      void client.datasets.collections.delete({ id: 'col-1', collectionIds: ['col-2'] });
      // @ts-expect-error update() 缺少定位分支
      void client.datasets.collections.update();
      // @ts-expect-error update 仅传 datasetId 缺少 externalFileId
      void client.datasets.collections.update({ datasetId: 'ds-1', name: 'x' });
    };
    expect(typeof _compileTimeNegativeChecks).toBe('function');
  });

  it('preserves v0.1.0 score array access and normalizes legacy numeric chat quote scores', async () => {
    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      defaultAppId: '68ad85a7463006c963799a05',
      fetch: async (input) => {
        const url = String(input);
        if (url.includes('/core/chat/record/getResData')) {
          return new Response(
            JSON.stringify({
              code: 200,
              data: [
                {
                  id: 'node-1',
                  nodeId: 'node-1',
                  moduleType: 'datasetSearchNode',
                  moduleName: '检索',
                  quoteList: [
                    {
                      id: 'q1',
                      externalSource: { chunkId: 'ext-q1' },
                      q: '历史正文',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'legacy.md',
                      chunkIndex: 0,
                      score: 0.75
                    },
                    {
                      id: 'q2',
                      q: '零分历史正文',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'zero.md',
                      chunkIndex: 1,
                      score: 0
                    },
                    {
                      id: 'q3',
                      externalSource: { chunkId: 'ext-q3' },
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'brief-legacy.md',
                      chunkIndex: 2,
                      score: 0.42
                    },
                    {
                      id: 'q4',
                      q: '现行数组正文',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      updateTime: '2026-01-01T00:00:00.000Z',
                      sourceName: 'modern.md',
                      chunkIndex: 3,
                      score: [{ type: 'embedding', value: 0.91, index: 0 }]
                    }
                  ],
                  retrievalResults: [
                    {
                      id: 'r1',
                      q: '检索候选正文',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'ret.md',
                      chunkIndex: 0,
                      score: 0.63
                    }
                  ]
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              list: [
                {
                  dataId: 'ai-1',
                  obj: 'AI',
                  value: [],
                  totalQuoteList: [
                    {
                      id: 'q5',
                      q: '锚点历史正文',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'anchor.md',
                      chunkIndex: 1,
                      score: 0.75
                    },
                    {
                      id: 'q6',
                      datasetId: 'ds-1',
                      collectionId: 'col-1',
                      sourceName: 'anchor-modern.md',
                      chunkIndex: 2,
                      score: [{ type: 'reRank', value: 0.95, index: 0 }]
                    }
                  ],
                  responseData: [
                    {
                      id: 'node-2',
                      nodeId: 'node-2',
                      moduleType: 'datasetSearchNode',
                      moduleName: '检索',
                      quoteList: [
                        {
                          id: 'q7',
                          q: '锚点详情历史正文',
                          datasetId: 'ds-1',
                          collectionId: 'col-1',
                          sourceName: 'anchor-node.md',
                          chunkIndex: 0,
                          score: 0
                        }
                      ]
                    }
                  ]
                }
              ],
              total: 1,
              hasMorePrev: false,
              hasMoreNext: false,
              prevCursor: null,
              nextCursor: null
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const resData = await client.chat.records.getResponseData({ chatId: 'c1', dataId: 'ai-1' });
    const quotes = resData[0]?.quoteList ?? [];
    expect(quotes).toHaveLength(4);

    // v0.1.0 消费者兼容回归：按 'q' in quote 收窄后可直接调用 quote.score.map(...) 与 quote.updateTime.slice(0, 10)
    const v010MappedScores = quotes.map((quote) => {
      if ('q' in quote) {
        return {
          date: quote.updateTime.slice(0, 10),
          values: quote.score.map((item) => item.value)
        };
      }
      return {
        date: null,
        values: quote.score.map((item) => item.value)
      };
    });
    expect(v010MappedScores).toEqual([
      { date: '', values: [] },
      { date: '', values: [] },
      { date: null, values: [] },
      { date: '2026-01-01', values: [0.91] }
    ]);
    expect('updateTime' in quotes[2]!).toBe(false);
    expect(quotes[0]?.externalSource?.chunkId).toBe('ext-q1');
    expect(quotes[2]?.externalSource?.chunkId).toBe('ext-q3');

    expect(quotes[0]?.legacyScore).toBe(0.75);
    expect(quotes[1]?.legacyScore).toBe(0);
    expect(quotes[2]?.legacyScore).toBe(0.42);
    expect(quotes[3]?.legacyScore).toBeUndefined();
    expect(resData[0]?.retrievalResults?.[0]?.score).toEqual([]);
    expect(resData[0]?.retrievalResults?.[0]?.legacyScore).toBe(0.63);
    expect(
      resData[0]?.retrievalResults?.[0] && 'q' in resData[0].retrievalResults[0]
        ? resData[0].retrievalResults[0].updateTime
        : undefined
    ).toBe('');

    const anchorRes = await client.chat.records.listByAnchor({ chatId: 'c1' });
    const aiItem = anchorRes.list[0];
    const anchorQuotes = aiItem?.obj === 'AI' ? (aiItem.totalQuoteList ?? []) : [];
    const anchorV010 = anchorQuotes.map((quote) =>
      'q' in quote
        ? { date: quote.updateTime.slice(0, 10), values: quote.score.map((item) => item.value) }
        : { date: null, values: quote.score.map((item) => item.value) }
    );
    expect(anchorV010).toEqual([
      { date: '', values: [] },
      { date: null, values: [0.95] }
    ]);
    const anchorQuote0 = anchorQuotes[0];
    expect(anchorQuote0 && 'q' in anchorQuote0 ? anchorQuote0.q : undefined).toBe('锚点历史正文');
    expect(anchorQuote0?.legacyScore).toBe(0.75);
    expect(anchorQuotes[1]?.legacyScore).toBeUndefined();

    const anchorNodeQuotes =
      aiItem?.obj === 'AI' ? (aiItem.responseData?.[0]?.quoteList ?? []) : [];
    const anchorNodeQuote = anchorNodeQuotes[0];
    expect(anchorNodeQuote?.score).toEqual([]);
    expect(anchorNodeQuote?.legacyScore).toBe(0);
    expect(
      anchorNodeQuote && 'q' in anchorNodeQuote ? anchorNodeQuote.updateTime.slice(0, 10) : null
    ).toBe('');

    const _searchScoreTypeCheck = (item: DatasetsSearchRes['list'][number]) => {
      const values: number[] = item.score.map((entry) => entry.value);
      // @ts-expect-error DatasetsSearchRes score remains strict score object array
      const invalidScalar: number = item.score;
      // @ts-expect-error DatasetsSearchRes does not expose legacyScore
      const invalidLegacy = item.legacyScore;
      return { values, invalidScalar, invalidLegacy };
    };
    expect(typeof _searchScoreTypeCheck).toBe('function');
  });
});
