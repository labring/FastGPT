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
  getExternalQuoteAction,
  resolveExternalQuoteChunkDisplay
} from '@/web/core/chat/record/externalQuote';

describe('web/core/chat/record/externalQuote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deduplicates quoteIds, splits 101 unique ids into 100 + 1, and indexes results by normalized quoteId', async () => {
    const rawIds = [
      '507F1F77BCF86CD799439001',
      ...Array.from({ length: 100 }, (_, idx) => `q-${idx + 2}`)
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
    expect(mocks.getExternalQuoteChunks.mock.calls[0]?.[0].quoteIds).toHaveLength(100);
    expect(mocks.getExternalQuoteChunks.mock.calls[1]?.[0].quoteIds).toHaveLength(1);
    expect(result.size).toBe(101);
    expect(result.get('507f1f77bcf86cd799439001')?.q).toBe('body:507f1f77bcf86cd799439001');
    expect(result.get('q-101')?.q).toBe('body:q-101');
  });

  it('keeps results from the second batch when the first batch fails', async () => {
    mocks.getExternalQuoteChunks.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({
      items: [{ quoteId: 'q-101', status: 'ok', q: 'last chunk' }]
    });

    const result = await fetchExternalQuoteChunkMap({
      quoteIds: Array.from({ length: 101 }, (_, i) => `q-${i + 1}`),
      chatAuthTarget: { appId: 'app-1' },
      chatId: 'chat-1',
      chatItemDataId: 'item-1'
    });

    expect(result.size).toBe(101);
    expect(result.get('q-1')).toEqual({ quoteId: 'q-1', status: 'error' });
    expect(result.get('q-100')).toEqual({ quoteId: 'q-100', status: 'error' });
    expect(result.get('q-101')?.q).toBe('last chunk');
  });

  it('prefers a permitted preview and only opens valid links when file access is allowed', () => {
    const link = { sourceUrl: 'https://docs.example.com/file' };
    const doc = { ...link, documentId: 'd', capabilities: { getDocument: true } };

    expect(
      getExternalQuoteAction({ source: doc, showFullText: true, canDownloadSource: true })?.type
    ).toBe('preview');
    expect(
      getExternalQuoteAction({ source: doc, showFullText: true, canDownloadSource: false })?.type
    ).toBe('preview');
    expect(
      getExternalQuoteAction({ source: doc, showFullText: false, canDownloadSource: true })
    ).toBeUndefined();
    expect(
      getExternalQuoteAction({ source: link, showFullText: true, canDownloadSource: true })
    ).toEqual({ type: 'link', url: link.sourceUrl });
    expect(
      getExternalQuoteAction({ source: link, showFullText: true, canDownloadSource: false })
    ).toBeUndefined();
    expect(
      getExternalQuoteAction({
        source: { sourceUrl: 'file:///tmp/a' },
        showFullText: true,
        canDownloadSource: true
      })
    ).toBeUndefined();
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
