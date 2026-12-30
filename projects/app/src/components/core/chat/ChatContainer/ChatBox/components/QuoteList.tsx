import React, { useMemo } from 'react';
import { Box, Skeleton, useTheme } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';

import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import type { ExternalQuoteChunkItemType } from '@fastgpt/global/openapi/core/chat/record/api';
import QuoteItem, { formatScore } from '@/components/core/dataset/QuoteItem';
import { useContextSelector } from 'use-context-selector';
import { WorkflowRuntimeContext } from '../../context/workflowRuntimeContext';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getQuoteDataList } from '@/web/core/chat/record/api';
import {
  fetchExternalQuoteChunkMap,
  resolveExternalQuoteChunkDisplay
} from '@/web/core/chat/record/externalQuote';
import { toChatAuthApiTarget } from '@/web/core/chat/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

const QuoteList = React.memo(function QuoteList({
  chatItemDataId = '',
  rawSearch = []
}: {
  chatItemDataId?: string;
  rawSearch: SearchDataResponseQuoteListItemType[];
}) {
  const { t } = useTranslation();
  const theme = useTheme();

  const sourceTarget = useContextSelector(WorkflowRuntimeContext, (v) => v.sourceTarget);
  const chatId = useContextSelector(WorkflowRuntimeContext, (v) => v.chatId);
  const outLinkAuthData = useContextSelector(WorkflowRuntimeContext, (v) => v.outLinkAuthData);
  const chatAuthTarget = useMemo(
    () => toChatAuthApiTarget({ sourceTarget, outLinkAuthData }),
    [sourceTarget, outLinkAuthData]
  );
  const rawSourceBoxProps = useMemo(
    () => ({
      ...chatAuthTarget,
      chatId,
      chatItemDataId
    }),
    [chatAuthTarget, chatId, chatItemDataId]
  );
  const isShowFullText = useContextSelector(ChatItemContext, (v) => v.isShowFullText);
  const canDownloadSource = useContextSelector(ChatItemContext, (v) => v.canDownloadSource);
  const showRouteToDatasetDetail = useContextSelector(
    ChatItemContext,
    (v) => v.showRouteToDatasetDetail
  );

  const nativeRawSearch = useMemo(
    () => rawSearch.filter((item) => !item.externalSource),
    [rawSearch]
  );
  const supportedExternalRawSearch = useMemo(
    () => rawSearch.filter((item) => item.externalSource?.capabilities?.getChunks),
    [rawSearch]
  );

  const { data: quoteList, loading: loadingNative } = useRequest(
    async () =>
      !!chatItemDataId && nativeRawSearch.length > 0
        ? await getQuoteDataList({
            datasetDataIdList: nativeRawSearch.map((item) => item.id),
            collectionIdList: [...new Set(nativeRawSearch.map((item) => item.collectionId))],
            ...chatAuthTarget,
            chatId,
            chatItemDataId
          })
        : [],
    {
      refreshDeps: [nativeRawSearch, chatId, chatItemDataId, chatAuthTarget],
      manual: false
    }
  );

  const {
    data: externalChunkMap,
    loading: loadingExternal,
    error: externalChunkError
  } = useRequest(
    async () => {
      if (!chatItemDataId || supportedExternalRawSearch.length === 0) {
        return new Map<string, ExternalQuoteChunkItemType>();
      }

      return await fetchExternalQuoteChunkMap({
        quoteIds: supportedExternalRawSearch.map((item) => item.id),
        chatAuthTarget,
        chatId,
        chatItemDataId
      });
    },
    {
      refreshDeps: [supportedExternalRawSearch, chatId, chatItemDataId, chatAuthTarget],
      manual: false
    }
  );

  const isLoadingQuoteList =
    !!chatItemDataId &&
    ((nativeRawSearch.length > 0 && loadingNative) ||
      (supportedExternalRawSearch.length > 0 && loadingExternal));

  const formatedDataList = useMemo(() => {
    if (isLoadingQuoteList) return [];

    const processedData = rawSearch.map((item) => {
      if (item.externalSource) {
        // 单节点调试无 chatItemDataId 时直接展示内存检索结果；对话记录中统一按能力走透传读取。
        if (!chatItemDataId) {
          return {
            ...item,
            q: ('q' in item ? item.q : undefined) || '',
            a: ''
          };
        }
        const fetched = externalChunkMap?.get(normalizeEntityId(item.id));
        const display = resolveExternalQuoteChunkDisplay({
          canReadExternalChunk: item.externalSource.capabilities?.getChunks,
          fetchedChunk: fetched,
          hasError: Boolean(externalChunkError),
          fallbackWhenIdle: true
        });
        return {
          ...item,
          q: display.content || (display.statusTipKey ? t(display.statusTipKey) : ''),
          a: ''
        };
      }
      if (chatItemDataId && quoteList) {
        const normalizedItemId = normalizeEntityId(item.id);
        const currentFilterItem = quoteList.find(
          (res) => normalizeEntityId(res._id) === normalizedItemId
        );
        return {
          ...item,
          q: currentFilterItem?.q || '',
          a: currentFilterItem?.a || '',
          imagePreivewUrl: currentFilterItem?.imagePreivewUrl,
          metadata: item.metadata ?? currentFilterItem?.metadata
        };
      }

      return { ...item, q: ('q' in item ? item.q : undefined) || '' };
    });

    return processedData.sort((a, b) => {
      const aScore = formatScore(a.score);
      const bScore = formatScore(b.score);
      return (bScore.primaryScore?.value || 0) - (aScore.primaryScore?.value || 0);
    });
  }, [
    rawSearch,
    quoteList,
    externalChunkMap,
    externalChunkError,
    chatItemDataId,
    isLoadingQuoteList,
    t
  ]);

  if (isLoadingQuoteList) {
    return (
      <Box aria-busy={'true'}>
        {Array.from({ length: 3 }).map((_, index) => (
          <Skeleton
            key={index}
            h={'72px'}
            borderRadius={'sm'}
            _notLast={{ mb: 2 }}
            startColor={'myGray.100'}
            endColor={'myGray.200'}
          />
        ))}
      </Box>
    );
  }

  return (
    <>
      {formatedDataList.map((item, i) => (
        <Box
          key={i}
          flex={'1 0 0'}
          p={2}
          borderRadius={'sm'}
          border={theme.borders.base}
          _notLast={{ mb: 2 }}
          _hover={{ '& .hover-data': { display: 'flex' } }}
          bg={i % 2 === 0 ? 'white' : 'myWhite.500'}
        >
          <QuoteItem
            quoteItem={item}
            canDownloadSource={canDownloadSource && (!item.externalSource || isShowFullText)}
            canEditData={item.externalSource ? false : showRouteToDatasetDetail}
            canEditDataset={item.externalSource ? false : showRouteToDatasetDetail}
            {...rawSourceBoxProps}
          />
        </Box>
      ))}
    </>
  );
});

export default QuoteList;
