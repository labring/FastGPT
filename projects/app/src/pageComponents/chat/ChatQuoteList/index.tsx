import React, { useState } from 'react';
import dynamic from 'next/dynamic';
import { useContextSelector } from 'use-context-selector';
import { type SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import {
  ChatItemContext,
  type GetCollectionQuoteDataProps,
  type GetExternalQuoteSourceDataProps,
  type GetQuoteProps
} from '@/web/core/chat/context/chatItemContext';
import ExternalQuoteSourceReader from './ExternalQuoteSourceReader';
import QuoteReader from './QuoteReader';

const CollectionQuoteReader = dynamic(() => import('./CollectionQuoteReader'), {
  ssr: false
});

type Props = {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetQuoteProps;
  singleQuote?: boolean;
  onClose: () => void;
};

/**
 * 管理引用总览与分块详情之间的切换；外部引用变化由父级 key 触发同步重置。
 */
const ChatQuoteListContent = ({
  rawSearch = [],
  metadata,
  singleQuote = false,
  onClose
}: Props) => {
  const isShowFullText = useContextSelector(ChatItemContext, (v) => v.isShowFullText);
  const [activeMetadata, setActiveMetadata] = useState<GetQuoteProps>(metadata);
  const [canBackToQuoteList, setCanBackToQuoteList] = useState(false);

  if (isShowFullText && 'remoteDocumentId' in activeMetadata) {
    return (
      <ExternalQuoteSourceReader
        rawSearch={rawSearch}
        metadata={activeMetadata}
        singleQuote={singleQuote}
        onClose={onClose}
        onBack={
          canBackToQuoteList
            ? () => {
                setActiveMetadata(metadata);
                setCanBackToQuoteList(false);
              }
            : undefined
        }
      />
    );
  } else if (
    isShowFullText &&
    'collectionId' in activeMetadata &&
    !('remoteDocumentId' in activeMetadata)
  ) {
    return (
      <CollectionQuoteReader
        rawSearch={rawSearch}
        metadata={activeMetadata}
        singleQuote={singleQuote}
        onClose={onClose}
        onBack={
          canBackToQuoteList
            ? () => {
                setActiveMetadata(metadata);
                setCanBackToQuoteList(false);
              }
            : undefined
        }
      />
    );
  } else if ('collectionIdList' in activeMetadata) {
    return (
      <QuoteReader
        rawSearch={rawSearch}
        metadata={activeMetadata}
        singleQuote={singleQuote}
        onClose={onClose}
        onOpenCollectionQuote={
          isShowFullText
            ? (nextMetadata: GetCollectionQuoteDataProps) => {
                setActiveMetadata(nextMetadata);
                setCanBackToQuoteList(true);
              }
            : undefined
        }
        onOpenExternalSource={
          isShowFullText
            ? (nextMetadata: GetExternalQuoteSourceDataProps) => {
                setActiveMetadata(nextMetadata);
                setCanBackToQuoteList(true);
              }
            : undefined
        }
      />
    );
  }

  return null;
};

/**
 * 引用入口由外部对话状态驱动；metadata 变化时必须同步卸载旧阅读器，避免首帧使用旧授权或引用。
 */
const ChatQuoteList = (props: Props) => {
  const contentKey = JSON.stringify({ metadata: props.metadata, singleQuote: props.singleQuote });

  return <ChatQuoteListContent key={contentKey} {...props} />;
};

export default ChatQuoteList;
