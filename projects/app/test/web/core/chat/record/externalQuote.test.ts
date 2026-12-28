import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

const mocks = vi.hoisted(() => ({
  getExternalQuoteChunks: vi.fn()
}));

vi.mock('@/web/core/chat/record/api', () => ({
  getExternalQuoteChunks: mocks.getExternalQuoteChunks
}));

import {
  fetchExternalQuoteChunkMap,
  resolveExternalQuoteChunkDisplay
} from '@/web/core/chat/record/externalQuote';

describe('web/core/chat/record/externalQuote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deduplicates quoteIds, batches by 30, and indexes results by normalized quoteId', async () => {
    const rawIds = [
      '507F1F77BCF86CD799439001',
      ...Array.from({ length: 31 }, (_, idx) => `q-${idx + 2}`)
    ];
    mocks.getExternalQuoteChunks.mockImplementation(
      async ({ quoteIds }: { quoteIds: string[] }) => ({
        items: quoteIds.map((quoteId) => ({
          quoteId,
          status: 'ok' as const,
          q: `body:${quoteId}`
        }))
      })
    );

    const result = await fetchExternalQuoteChunkMap({
      quoteIds: [...rawIds, '507f1f77bcf86cd799439001', 'q-2'],
      chatAuthTarget: { appId: 'app-1' },
      chatId: 'chat-1',
      chatItemDataId: 'item-1'
    });

    expect(mocks.getExternalQuoteChunks).toHaveBeenCalledTimes(2);
    expect(mocks.getExternalQuoteChunks.mock.calls[0]?.[0].quoteIds).toHaveLength(30);
    expect(mocks.getExternalQuoteChunks.mock.calls[1]?.[0].quoteIds).toHaveLength(2);
    expect(result.size).toBe(32);
    expect(result.get('507f1f77bcf86cd799439001')?.q).toBe('body:507f1f77bcf86cd799439001');
    expect(result.get('q-32')?.q).toBe('body:q-32');
  });

  it('maps external chunk states consistently without leaking stale errors during loading', () => {
    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        hasError: true,
        isLoading: true
      })
    ).toEqual({ content: '', statusTipKey: undefined });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: false
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_read_unsupported') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        hasAuth: false
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_unavailable') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fetchedChunk: { quoteId: 'q1', status: 'ok', q: 'hello' }
      })
    ).toEqual({ content: 'hello', statusTipKey: undefined });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fetchedChunk: { quoteId: 'q1', status: 'ok', q: '' }
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:chat.quote.No Data') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fetchedChunk: { quoteId: 'q1', status: 'not_found' }
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_not_found') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fetchedChunk: { quoteId: 'q1', status: 'unavailable' }
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_unavailable') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fetchedChunk: { quoteId: 'q1', status: 'error' }
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_load_failed') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        hasError: true
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:external_chunk_load_failed') });

    expect(
      resolveExternalQuoteChunkDisplay({
        canReadExternalChunk: true,
        fallbackWhenIdle: true
      })
    ).toEqual({ content: '', statusTipKey: i18nT('chat:chat.quote.No Data') });
  });
});
