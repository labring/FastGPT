import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';

const mocks = vi.hoisted(() => ({
  getQuoteDataList: vi.fn(),
  isPc: true,
  capturedQuoteItems: [] as Array<{
    onClick?: () => void;
    canPlayMedia?: boolean;
    q: string;
    sourceName: string;
  }>
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k })
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: mocks.isPc })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({
    data: [
      {
        _id: '68ad85a7463006c963799b01',
        q: '音频转写正文',
        a: '',
        metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
      }
    ],
    loading: false
  })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/Tabs/FillRowTabs', () => ({
  default: () => null
}));
vi.mock('@/web/core/chat/record/api', () => ({
  getQuoteDataList: mocks.getQuoteDataList
}));
vi.mock('@/pageComponents/chat/ChatQuoteList/QuoteItem', () => ({
  default: (props: {
    onClick?: () => void;
    canPlayMedia?: boolean;
    q: string;
    sourceName: string;
  }) => {
    mocks.capturedQuoteItems.push(props);
    return React.createElement(
      'div',
      {
        'data-quote-item': props.sourceName,
        'data-clickable': String(Boolean(props.onClick)),
        'data-can-play-media': String(Boolean(props.canPlayMedia))
      },
      props.q
    );
  }
}));

import {
  ChatItemContext,
  type GetCollectionQuoteDataProps
} from '@/web/core/chat/context/chatItemContext';
import QuoteReader from '@/pageComponents/chat/ChatQuoteList/QuoteReader';

type ChatItemContextValue = React.ComponentProps<typeof ChatItemContext.Provider>['value'];

const rawSearch: SearchDataResponseQuoteListItemType[] = [
  {
    id: '68ad85a7463006c963799b01',
    chunkIndex: 0,
    datasetId: '68ad85a7463006c963799a07',
    collectionId: '68ad85a7463006c963799a06',
    collectionType: DatasetCollectionTypeEnum.audio,
    sourceId: 'dataset/68ad85a7463006c963799a07/demo.mp3',
    sourceName: 'demo.mp3',
    score: [],
    metadata: { startSeconds: 10, endSeconds: 30, title: '章节一' }
  }
];

const ChatItemProvider = ChatItemContext.Provider as React.ComponentType<{
  value: ChatItemContextValue;
  children?: React.ReactNode;
}>;

const renderQuoteReader = ({
  isShowFullText,
  canDownloadSource,
  onOpenCollectionQuote
}: {
  isShowFullText: boolean;
  canDownloadSource: boolean;
  onOpenCollectionQuote?: (metadata: GetCollectionQuoteDataProps) => void;
}) =>
  renderToStaticMarkup(
    React.createElement(
      ChatItemProvider,
      {
        value: {
          isShowFullText,
          canDownloadSource
        } as ChatItemContextValue
      },
      React.createElement(QuoteReader, {
        rawSearch,
        metadata: {
          appId: '68ad85a7463006c963799a01',
          chatId: 'chat-1',
          chatItemDataId: 'item-1',
          collectionIdList: ['68ad85a7463006c963799a06']
        },
        onClose: () => {},
        onOpenCollectionQuote
      })
    )
  );

describe('QuoteReader two-tier showFullText & canDownloadSource behavior', () => {
  beforeEach(() => {
    mocks.capturedQuoteItems.length = 0;
    mocks.isPc = true;
  });

  it('disables collection drawer jump when showFullText=false while keeping cited text and canDownloadSource playback', () => {
    const onOpenCollectionQuote = vi.fn();
    const html = renderQuoteReader({
      isShowFullText: false,
      canDownloadSource: true,
      onOpenCollectionQuote
    });

    expect(mocks.capturedQuoteItems).toHaveLength(1);
    expect(mocks.capturedQuoteItems[0].onClick).toBeUndefined();
    expect(mocks.capturedQuoteItems[0].canPlayMedia).toBe(true);
    expect(html).toContain('data-clickable="false"');
    expect(html).toContain('data-can-play-media="true"');
    expect(onOpenCollectionQuote).not.toHaveBeenCalled();
  });

  it('enables collection drawer jump when showFullText=true and hides media player when canDownloadSource=false', () => {
    const onOpenCollectionQuote = vi.fn();
    renderQuoteReader({
      isShowFullText: true,
      canDownloadSource: false,
      onOpenCollectionQuote
    });

    expect(mocks.capturedQuoteItems).toHaveLength(1);
    expect(mocks.capturedQuoteItems[0].onClick).toBeTypeOf('function');
    expect(mocks.capturedQuoteItems[0].canPlayMedia).toBe(false);

    mocks.capturedQuoteItems[0].onClick?.();
    expect(onOpenCollectionQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        collectionId: '68ad85a7463006c963799a06',
        quoteId: '68ad85a7463006c963799b01'
      })
    );
  });
});
