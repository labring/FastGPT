import { describe, expect, it } from 'vitest';
import { FastGptError } from '../src/core/errors';
import {
  isAgentAskInteractive,
  isPaymentPauseInteractive,
  isUserInputInteractive,
  isUserSelectInteractive,
  isWorkflowBuilderPreviewInteractive
} from '../src/helpers/interactive';
import { createCursorPaginator, createPageNumPaginator } from '../src/helpers/pagination';
import { FastGPT } from '../src/index';
import { parseJsonRecord } from './testUtils';

const parseOffsetPageBody = (raw: unknown): { offset: number; pageSize: number } => {
  const body = parseJsonRecord(raw);
  if (typeof body.offset !== 'number' || typeof body.pageSize !== 'number') {
    throw new Error('Expected numeric offset and pageSize in request body');
  }
  return { offset: body.offset, pageSize: body.pageSize };
};

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });

describe('OpenAPI-Backed Helpers (Interactive Workflow & Auto-Pagination)', () => {
  it('detects flat interactive cards, enforces status semantics, and forwards optional interruptId on resume', async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-app-key',
      fetch: async (_url, init) => {
        const body = parseJsonRecord(init?.body);
        sentPayloads.push(body);
        return jsonRes({
          id: 'cmpl-resume',
          choices: [{ index: 0, message: { role: 'assistant', content: '已继续执行完成' } }]
        });
      }
    });

    // 1. 非流式 completionsV2 仅返回扁平 { type, params }（缺省 status / interruptId 视为挂起）
    const selectCard = {
      type: 'userSelect',
      params: {
        description: '请选择审批路径',
        userSelectOptions: [
          { key: 'opt1', value: '通过' },
          { key: 'opt2', value: '驳回' }
        ]
      }
    };
    const nonStreamCompletion = {
      id: 'cmpl-1',
      choices: [
        { index: 0, message: { role: 'assistant', content: [{ interactive: selectCard }] } }
      ]
    };

    expect(client.chat.interactive.isPending(nonStreamCompletion)).toBe(true);
    const prompt = client.chat.interactive.extract(nonStreamCompletion);
    expect(isUserSelectInteractive(prompt) && !isUserInputInteractive(prompt)).toBe(true);
    expect([prompt?.interruptId, prompt?.status]).toEqual([undefined, undefined]);
    if (prompt?.type === 'userSelect') {
      expect(prompt.params.userSelectOptions[0]?.value).toBe('通过');
    }

    // 2. 覆盖其余 4 种扁平交互类型、三态 status + 未知状态 fail-closed 与未知卡片降级
    const pendingStreamCard = client.chat.interactive.extract({
      interactive: {
        type: 'userInput',
        interruptId: 'int_form_01',
        status: 'pending',
        params: {
          description: '请补充项目预算',
          inputForm: [{ type: 'input', key: 'project', label: '项目', required: true }]
        }
      }
    });
    expect(isUserInputInteractive(pendingStreamCard)).toBe(true);
    expect([pendingStreamCard?.interruptId, pendingStreamCard?.status]).toEqual([
      'int_form_01',
      'pending'
    ]);
    expect(client.chat.interactive.isPending(pendingStreamCard)).toBe(true);
    const submittedForm = client.chat.interactive.extract({
      type: 'userInput',
      interruptId: 'int_form_02',
      status: 'submitted',
      params: { inputForm: [{ key: 'project' }], submitted: true }
    });
    expect(isUserInputInteractive(submittedForm) && submittedForm.params.submitted === true).toBe(
      true
    );
    expect(client.chat.interactive.isPending(submittedForm)).toBe(false);
    const nullDescPause = client.chat.interactive.extract({
      type: 'paymentPause',
      params: { description: null }
    });
    expect(isPaymentPauseInteractive(nullDescPause)).toBe(true);

    for (const status of ['submitted', 'expired', 'future_terminal_state'] as const) {
      const card = {
        interactive: {
          type: 'paymentPause',
          interruptId: 'int_pay_01',
          status,
          params: { description: '余额不足' }
        }
      };
      const parsed = client.chat.interactive.extract(card);
      expect(isPaymentPauseInteractive(parsed) && parsed.status === status).toBe(true);
      expect(client.chat.interactive.isPending(card)).toBe(false);
      expect(client.chat.interactive.isPending(parsed)).toBe(false);
    }

    const askCard = client.chat.interactive.extract({
      type: 'agentAsk',
      interruptId: 'int_ask_01',
      status: 'pending',
      params: { toolCallId: 'call_ask_1', arguments: '{"question":"确认环境？"}' }
    });
    expect(isAgentAskInteractive(askCard) && askCard.params.toolCallId === 'call_ask_1').toBe(true);

    const previewCard = client.chat.interactive.extract({
      type: 'workflowBuilderPreview',
      interruptId: 'int_prev_01',
      status: 'submitted',
      params: { toolCallId: 'call_prev_1', arguments: '{"nodes":[]}' }
    });
    expect(isWorkflowBuilderPreviewInteractive(previewCard)).toBe(true);
    expect(client.chat.interactive.isPending(previewCard)).toBe(false);

    const unknownPrompt = client.chat.interactive.extract({
      interactive: {
        type: 'futureCustomNode',
        interruptId: 'int_future_1',
        status: 'expired',
        params: { step: 1 }
      }
    });
    expect(unknownPrompt?.type === 'unknown' && unknownPrompt.rawType === 'futureCustomNode').toBe(
      true
    );
    expect(client.chat.interactive.isPending(unknownPrompt)).toBe(false);

    // 3. 残缺已知类型降级为 unknown 并清空空白元信息；非交互带 type 对象返回 null 且不阻断 choices
    const malformed = client.chat.interactive.extract({
      type: 'userSelect',
      interruptId: '   ',
      status: '   ',
      params: { userSelectOptions: 'invalid' }
    });
    expect([malformed?.type, malformed?.interruptId, malformed?.status]).toEqual([
      'unknown',
      undefined,
      undefined
    ]);

    for (const nonInteractive of [
      { type: 'answer', textDelta: 'hi' },
      { type: 'text', text: { content: 'hi' } },
      { type: 'flowNodeStatus', name: 'LLM', status: 'running' },
      { type: 'unknown', event: 'custom', data: {} }
    ]) {
      expect(client.chat.interactive.extract(nonInteractive)).toBeNull();
      expect(client.chat.interactive.isPending(nonInteractive)).toBe(false);
    }
    expect(
      client.chat.interactive.extract({
        type: 'chat.completion',
        choices: nonStreamCompletion.choices
      })?.type
    ).toBe('userSelect');

    // 4. 恢复 userSelect / userInput：undefined 与空白 interruptId 自动省略，有效值透传
    await client.chat.interactive.replyUserSelect({
      chatId: 'c-interactive',
      value: '通过',
      interruptId: prompt?.interruptId
    });
    await client.chat.interactive.replyUserSelect({
      chatId: 'c-interactive',
      value: '驳回',
      interruptId: '   '
    });
    await client.chat.interactive.replyUserForm({
      chatId: 'c-interactive',
      values: { project: 'FastGPT', budget: 1000 },
      interruptId: pendingStreamCard?.interruptId
    });

    expect(sentPayloads[0]?.messages).toEqual([{ role: 'user', content: '通过' }]);
    expect(sentPayloads[0]?.stream).toBe(false);
    expect('interruptId' in (sentPayloads[0] ?? {})).toBe(false);
    expect('interruptId' in (sentPayloads[1] ?? {})).toBe(false);
    expect(sentPayloads[2]?.interruptId).toBe('int_form_01');
    expect(sentPayloads[2]?.messages).toEqual([
      { role: 'user', content: JSON.stringify({ project: 'FastGPT', budget: 1000 }) }
    ]);
  });

  it('auto-paginates offset and pageNum list endpoints with maxItems, pages(), toArray(), and AbortSignal', async () => {
    const allItems = Array.from({ length: 5 }, (_, idx) => ({
      _id: `chunk-${idx + 1}`,
      q: `Q${idx + 1}`,
      a: `A${idx + 1}`
    }));
    const requestedOffsets: number[] = [];

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      fetch: async (_url, init) => {
        const body = parseOffsetPageBody(init?.body);
        requestedOffsets.push(body.offset);
        return jsonRes({
          code: 200,
          data: {
            total: allItems.length,
            list: allItems.slice(body.offset, body.offset + body.pageSize)
          }
        });
      }
    });

    // 1. 全量逐条遍历（pageSize=2，共 3 页：0, 2, 4）
    const collectedIds: string[] = [];
    for await (const item of client.datasets.data.listAutoPaging(
      { collectionId: 'col-1' },
      { pageSize: 2 }
    )) {
      collectedIds.push(item._id);
    }
    expect(collectedIds).toEqual(['chunk-1', 'chunk-2', 'chunk-3', 'chunk-4', 'chunk-5']);
    expect(requestedOffsets).toEqual([0, 2, 4]);

    // 2. maxItems 截断与 pages() 按页迭代
    requestedOffsets.length = 0;
    const pageSizes: number[] = [];
    for await (const page of client.datasets.data
      .listAutoPaging({ collectionId: 'col-1' }, { pageSize: 2, maxItems: 3 })
      .pages()) {
      pageSizes.push(page.length);
    }
    expect(pageSizes).toEqual([2, 1]);
    expect(requestedOffsets).toEqual([0, 2]);

    // 3. AbortSignal 中途取消
    const ac = new AbortController();
    ac.abort();
    await expect(
      client.datasets.data
        .listAutoPaging({ collectionId: 'col-1' }, { signal: ac.signal })
        .toArray()
    ).rejects.toThrow(FastGptError);

    // 4. 通用 pageNum 分页器
    const threeItems = allItems.slice(0, 3);
    const pageNums: number[] = [];
    const numPaged = await createPageNumPaginator({
      pageSize: 2,
      fetchPage: async ({ pageNum, pageSize }) => {
        pageNums.push(pageNum);
        const start = (pageNum - 1) * pageSize;
        return {
          total: threeItems.length,
          list: threeItems.slice(start, start + pageSize)
        };
      }
    }).toArray();
    expect(pageNums).toEqual([1, 2]);
    expect(numPaged.map((i) => i._id)).toEqual(['chunk-1', 'chunk-2', 'chunk-3']);
  });

  it('continues auto-paging without silent data loss when server clamps pageSize (e.g. max 500 or narrower route cap)', async () => {
    // 1. 模拟 FastGPT 服务端 PaginationPageSizeLimit = 500 截断规则：800 条数据，调用方传 pageSize: 1000
    const allCollections = Array.from({ length: 800 }, (_, idx) => ({
      _id: `col-${idx + 1}`
    }));
    const requestedPageSizes: number[] = [];

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      fetch: async (_url, init) => {
        const body = parseOffsetPageBody(init?.body);
        requestedPageSizes.push(body.pageSize);
        const serverClampedSize = Math.min(body.pageSize, 500);
        return jsonRes({
          code: 200,
          data: {
            total: allCollections.length,
            list: allCollections.slice(body.offset, body.offset + serverClampedSize)
          }
        });
      }
    });

    const collected = await client.datasets.collections
      .listAutoPaging({ datasetId: 'ds-1' }, { pageSize: 1000 })
      .toArray();
    expect(collected).toHaveLength(800);
    expect(collected[0]?._id).toBe('col-1');
    expect(collected[799]?._id).toBe('col-800');
    expect(requestedPageSizes.every((size) => size <= 500)).toBe(true);

    // 2. 模拟子接口更严格的页大小上限（如 100 条/页），offset 与 pageNum 模式均能完整翻完 250 条
    const allRecords = Array.from({ length: 250 }, (_, idx) => ({ _id: `rec-${idx + 1}` }));
    const narrowClient = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      fetch: async (_url, init) => {
        const body = parseOffsetPageBody(init?.body);
        const clamped = Math.min(body.pageSize, 100);
        return jsonRes({
          code: 200,
          data: {
            total: allRecords.length,
            list: allRecords.slice(body.offset, body.offset + clamped)
          }
        });
      }
    });
    const offsetAll = await narrowClient.datasets.collections
      .listAutoPaging({ datasetId: 'ds-2' }, { pageSize: 300 })
      .toArray();
    expect(offsetAll).toHaveLength(250);

    const pageNumCalls: Array<{ pageNum: number; pageSize: number }> = [];
    const pageNumAll = await createPageNumPaginator({
      pageSize: 1000,
      fetchPage: async ({ pageNum, pageSize }) => {
        pageNumCalls.push({ pageNum, pageSize });
        const clamped = Math.min(pageSize, 100);
        const start = (pageNum - 1) * clamped;
        return {
          total: allRecords.length,
          list: allRecords.slice(start, start + clamped)
        };
      }
    }).toArray();
    expect(pageNumAll).toHaveLength(250);
    expect(pageNumAll[0]?._id).toBe('rec-1');
    expect(pageNumAll[249]?._id).toBe('rec-250');
    // 全程保持一致的 pageSize 寻址基线，避免短页反推改写 pageSize 引发跨页重读
    expect(pageNumCalls).toEqual([
      { pageNum: 1, pageSize: 500 },
      { pageNum: 2, pageSize: 500 },
      { pageNum: 3, pageSize: 500 }
    ]);
  });

  it('preserves consistent pageNum addressing baseline on initialPageNum > 1 with server cap and honors pageSize/hasMore metadata', async () => {
    // 1. 复现边界场景：总计 120 条、服务端单页上限 50，客户端从 initialPageNum=3, pageSize=100 起始；
    // 第 3 页命中尾页（101..120，共 20 条），绝不能把后续 pageSize 改写为 20 回读第 61..120 条。
    const items120 = Array.from({ length: 120 }, (_, idx) => ({ _id: `item-${idx + 1}` }));
    const clampedCalls: Array<{ pageNum: number; pageSize: number }> = [];

    const tailItems = await createPageNumPaginator({
      initialPageNum: 3,
      pageSize: 100,
      fetchPage: async ({ pageNum, pageSize }) => {
        clampedCalls.push({ pageNum, pageSize });
        const clamped = Math.min(pageSize, 50);
        const start = (pageNum - 1) * clamped;
        return {
          total: items120.length,
          list: items120.slice(start, start + clamped)
        };
      }
    }).toArray();

    expect(tailItems.map((i) => i._id)).toEqual(
      Array.from({ length: 20 }, (_, idx) => `item-${101 + idx}`)
    );
    expect(clampedCalls).toEqual([
      { pageNum: 3, pageSize: 100 },
      { pageNum: 4, pageSize: 100 }
    ]);

    // 2. 若响应提供服务端实际 pageSize 或 hasMore 元数据，则精确终止且无需额外空页探测
    const metaCalls: Array<{ pageNum: number; pageSize: number }> = [];
    const metaTail = await createPageNumPaginator({
      initialPageNum: 3,
      pageSize: 100,
      fetchPage: async ({ pageNum, pageSize }) => {
        metaCalls.push({ pageNum, pageSize });
        const clamped = Math.min(pageSize, 50);
        const start = (pageNum - 1) * clamped;
        return {
          total: items120.length,
          pageSize: clamped,
          list: items120.slice(start, start + clamped)
        };
      }
    }).toArray();

    expect(metaTail).toHaveLength(20);
    expect(metaCalls).toEqual([{ pageNum: 3, pageSize: 100 }]);

    const hasMoreCalls: number[] = [];
    const hasMoreItems = await createPageNumPaginator({
      initialPageNum: 2,
      pageSize: 50,
      fetchPage: async ({ pageNum }) => {
        hasMoreCalls.push(pageNum);
        return {
          total: 200,
          hasMore: pageNum < 3,
          list: [{ _id: `p-${pageNum}` }]
        };
      }
    }).toArray();
    expect(hasMoreItems.map((i) => i._id)).toEqual(['p-2', 'p-3']);
    expect(hasMoreCalls).toEqual([2, 3]);
  });

  it('auto-paginates cursor endpoints via createCursorPaginator and apps.logs.searchAutoPaging', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const cursor1 = { timestamp: 1735689600000, id: '68ad85a7463006c963799a02' };

    const client = new FastGPT({
      baseUrl: 'https://api.example.com',
      apiKey: 'fastgpt-personal-key',
      defaultAppId: '68ad85a7463006c963799a05',
      fetch: async (input, init) => {
        const url = String(input);
        expect(url.endsWith('/api/core/app/logs/search')).toBe(true);
        const body = parseJsonRecord(init?.body);
        sentBodies.push(body);

        if (body.cursor === undefined) {
          return jsonRes({
            code: 200,
            data: {
              list: [
                {
                  _id: 'log-1',
                  chatId: 'c1',
                  updateTime: '2026-01-02T00:00:00.000Z',
                  source: 'api'
                },
                {
                  _id: 'log-2',
                  chatId: 'c2',
                  updateTime: '2026-01-01T00:00:00.000Z',
                  source: 'api'
                }
              ],
              nextCursor: cursor1
            }
          });
        }
        expect(body.cursor).toEqual(cursor1);
        return jsonRes({
          code: 200,
          data: {
            list: [
              {
                _id: 'log-3',
                chatId: 'c3',
                updateTime: '2025-12-31T00:00:00.000Z',
                source: 'api'
              }
            ]
          }
        });
      }
    });

    const logs = await client.apps.logs
      .searchAutoPaging({
        dateStart: '2025-12-01T00:00:00.000Z',
        dateEnd: '2026-01-03T00:00:00.000Z'
      })
      .toArray();
    expect(logs.map((item) => item._id)).toEqual(['log-1', 'log-2', 'log-3']);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]?.cursor).toBeUndefined();
    expect(sentBodies[1]?.cursor).toEqual(cursor1);

    // 验证 maxItems、maxPages、AbortSignal 控制
    const capped = await createCursorPaginator<string, string>({
      maxItems: 3,
      maxPages: 2,
      fetchPage: async ({ cursor }) => {
        if (cursor === undefined) {
          return { list: ['a', 'b'], nextCursor: 'cur-2' };
        }
        return { list: ['c', 'd'], nextCursor: 'cur-3' };
      }
    }).toArray();
    expect(capped).toEqual(['a', 'b', 'c']);

    const ac = new AbortController();
    ac.abort();
    await expect(
      createCursorPaginator<string, string>({
        signal: ac.signal,
        fetchPage: async () => ({ list: ['never'] })
      }).toArray()
    ).rejects.toThrow(FastGptError);
  });
});
