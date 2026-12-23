import { Box, Button, Flex, IconButton } from '@chakra-ui/react';
import { type SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useTranslation } from 'next-i18next';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import QuoteItem from './QuoteItem';
import { useMemo, useState } from 'react';
import { getSourceNameIcon } from '@fastgpt/global/core/dataset/utils';
import { formatScore } from '@/components/core/dataset/QuoteItem';
import {
  ChatItemContext,
  type GetAllQuoteDataProps,
  type GetCollectionQuoteDataProps,
  type GetExternalQuoteSourceDataProps
} from '@/web/core/chat/context/chatItemContext';
import { useContextSelector } from 'use-context-selector';
import { getQuoteDataList } from '@/web/core/chat/record/api';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getChatAuthTargetInput } from '@/web/core/chat/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

type MobileQuoteTab = 'detail' | 'source';

const QuoteReader = ({
  rawSearch,
  metadata,
  singleQuote = false,
  onClose,
  onOpenCollectionQuote,
  onOpenExternalSource
}: {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetAllQuoteDataProps;
  singleQuote?: boolean;
  onClose: () => void;
  onOpenCollectionQuote: (metadata: GetCollectionQuoteDataProps) => void;
  onOpenExternalSource?: (metadata: GetExternalQuoteSourceDataProps) => void;
}) => {
  const { t } = useTranslation();
  const { isPc } = useSystem();
  const isShowFullText = useContextSelector(ChatItemContext, (v) => v.isShowFullText);
  const [mobileTab, setMobileTab] = useState<MobileQuoteTab>('detail');

  const normalizedCollectionIds = useMemo(
    () => new Set(metadata.collectionIdList.map(normalizeEntityId)),
    [metadata.collectionIdList]
  );
  const filterRawSearch = useMemo(() => {
    return rawSearch.filter((item) =>
      normalizedCollectionIds.has(normalizeEntityId(item.collectionId))
    );
  }, [rawSearch, normalizedCollectionIds]);

  const nativeRawSearch = useMemo(() => {
    return filterRawSearch.filter((item) => !item.isExternalDataset);
  }, [filterRawSearch]);

  const { data: quoteList, loading } = useRequest(
    async () => {
      if (nativeRawSearch.length === 0) return [];
      const nativeCollectionIds = Array.from(
        new Set(nativeRawSearch.map((item) => item.collectionId))
      );
      return await getQuoteDataList({
        datasetDataIdList: nativeRawSearch.map((item) => item.id),
        collectionIdList: nativeCollectionIds,
        ...getChatAuthTargetInput(metadata),
        chatId: metadata.chatId,
        chatItemDataId: metadata.chatItemDataId
      });
    },
    {
      refreshDeps: [metadata, nativeRawSearch],
      manual: false
    }
  );

  const formatedDataList = useMemo(() => {
    return filterRawSearch
      .map((searchItem) => {
        if (searchItem.isExternalDataset) {
          return {
            id: searchItem.id,
            q: searchItem.q || t('chat:chat.quote.No Data'),
            a: '',
            score: searchItem.score,
            quoteId: searchItem.id,
            collectionId: searchItem.collectionId,
            datasetId: searchItem.datasetId,
            sourceId: searchItem.sourceId,
            sourceName: searchItem?.sourceName || '',
            sourceUrl: searchItem.sourceUrl,
            isExternalDataset: true,
            remoteDocumentId: searchItem.remoteDocumentId,
            canReadExternalSource: Boolean(
              searchItem.canReadExternalSource && searchItem.remoteDocumentId
            ),
            icon: getSourceNameIcon({
              sourceId: searchItem.sourceId,
              sourceName: searchItem.sourceName
            })
          };
        }

        const normalizedSearchId = normalizeEntityId(searchItem.id);
        const dataItem = quoteList?.find(
          (item) => normalizeEntityId(item._id) === normalizedSearchId
        );

        return {
          id: searchItem.id,
          q: dataItem?.q || t('chat:chat.quote.No Data'),
          a: dataItem?.a || '',
          score: searchItem.score,
          quoteId: searchItem.id,
          collectionId: searchItem.collectionId,
          datasetId: searchItem.datasetId,
          sourceId: searchItem.sourceId,
          sourceName: searchItem?.sourceName || '',
          sourceUrl: undefined,
          isExternalDataset: false,
          remoteDocumentId: undefined,
          canReadExternalSource: false,
          icon: getSourceNameIcon({
            sourceId: searchItem.sourceId,
            sourceName: searchItem.sourceName
          })
        };
      })
      .sort((a, b) => {
        const aScore = formatScore(a.score);
        const bScore = formatScore(b.score);
        return (bScore.primaryScore?.value || 0) - (aScore.primaryScore?.value || 0);
      });
  }, [quoteList, filterRawSearch, t]);

  const sourceDataList = useMemo(() => {
    const sourceMap = new Map<string, (typeof filterRawSearch)[number]>();

    filterRawSearch.forEach((item) => {
      const normalizedCollectionId = normalizeEntityId(item.collectionId);
      if (!sourceMap.has(normalizedCollectionId)) {
        sourceMap.set(normalizedCollectionId, item);
      }
    });

    return Array.from(sourceMap.values()).map((item) => ({
      quoteId: item.id,
      collectionId: item.collectionId,
      datasetId: item.datasetId,
      sourceId: item.sourceId,
      sourceName: item.sourceName || '',
      sourceUrl: item.sourceUrl,
      isExternalDataset: !!item.isExternalDataset,
      remoteDocumentId: item.remoteDocumentId,
      canReadExternalSource: Boolean(item.canReadExternalSource && item.remoteDocumentId),
      icon: getSourceNameIcon({
        sourceId: item.sourceId,
        sourceName: item.sourceName
      })
    }));
  }, [filterRawSearch]);

  const openCollectionQuote = ({
    quoteId,
    collectionId,
    sourceId,
    sourceName,
    sourceUrl,
    datasetId,
    isExternalDataset,
    remoteDocumentId,
    canReadExternalSource
  }: {
    quoteId: string;
    collectionId: string;
    sourceId?: string;
    sourceName: string;
    sourceUrl?: string;
    datasetId: string;
    isExternalDataset?: boolean;
    remoteDocumentId?: string;
    canReadExternalSource?: boolean;
  }) => {
    if (isExternalDataset) {
      if (!isShowFullText || !canReadExternalSource || !remoteDocumentId || !onOpenExternalSource) {
        return;
      }
      onOpenExternalSource({
        ...getChatAuthTargetInput(metadata),
        chatId: metadata.chatId,
        chatItemDataId: metadata.chatItemDataId,
        quoteId,
        collectionId,
        datasetId,
        remoteDocumentId,
        sourceName,
        sourceUrl
      });
      return;
    }

    if (!sourceId) return;

    onOpenCollectionQuote({
      ...getChatAuthTargetInput(metadata),
      chatId: metadata.chatId,
      chatItemDataId: metadata.chatItemDataId,
      quoteId,
      collectionId,
      sourceId,
      sourceName,
      datasetId
    });
  };

  const quoteDetailList = (
    <MyBox
      flex={'1 0 0'}
      p={'12px'}
      pt={singleQuote ? '48px' : '12px'}
      overflow={'auto'}
      isLoading={loading}
    >
      {!loading && (
        <Flex flexDir={'column'} gap={'12px'}>
          {formatedDataList?.map((item) => {
            const canOpenExternal =
              item.isExternalDataset &&
              isShowFullText &&
              item.canReadExternalSource &&
              Boolean(item.remoteDocumentId) &&
              Boolean(onOpenExternalSource);
            const canOpenNative = !item.isExternalDataset && Boolean(item.sourceId);

            return (
              <QuoteItem
                key={item.id}
                icon={item.icon}
                sourceName={item.sourceName}
                sourceUrl={item.sourceUrl}
                q={item.q}
                a={item.a}
                alwaysShowCopy={singleQuote}
                onViewSource={
                  singleQuote && canOpenExternal ? () => openCollectionQuote(item) : undefined
                }
                onClick={
                  singleQuote || (!canOpenNative && !canOpenExternal)
                    ? undefined
                    : () => openCollectionQuote(item)
                }
              />
            );
          })}
        </Flex>
      )}
    </MyBox>
  );

  const quoteSourceList = (
    <Box flex={'1 0 0'} p={'12px'} overflow={'auto'}>
      <Flex flexDir={'column'} gap={'8px'}>
        {sourceDataList.map((item) => {
          const canOpenSource = item.isExternalDataset
            ? isShowFullText &&
              item.canReadExternalSource &&
              Boolean(item.remoteDocumentId) &&
              Boolean(onOpenExternalSource)
            : Boolean(item.sourceId);

          return (
            <Button
              key={item.collectionId}
              type={'button'}
              variant={'unstyled'}
              display={'flex'}
              w={'full'}
              alignItems={'center'}
              justifyContent={'flex-start'}
              gap={'8px'}
              minH={'40px'}
              h={'auto'}
              px={'12px'}
              py={'10px'}
              borderRadius={'6px'}
              color={'myGray.900'}
              fontSize={'14px'}
              lineHeight={'20px'}
              fontWeight={'normal'}
              textAlign={'left'}
              isDisabled={!canOpenSource}
              _disabled={{ opacity: 1, cursor: 'default' }}
              _hover={
                canOpenSource
                  ? {
                      bg: 'rgba(51, 112, 255, 0.08)',
                      color: 'primary.600'
                    }
                  : undefined
              }
              _focusVisible={{ boxShadow: 'outline' }}
              onClick={() => openCollectionQuote(item)}
            >
              <MyIcon name={item.icon as any} flexShrink={0} w={'16px'} />
              <MyTooltip label={item.sourceName} showOnlyWhenOverflow>
                <Box className={'textEllipsis'} minW={0}>
                  {item.sourceName}
                </Box>
              </MyTooltip>
            </Button>
          );
        })}
      </Flex>
    </Box>
  );

  return (
    <Flex flexDirection={'column'} minH={'full'} h={'full'} position={'relative'}>
      {!singleQuote && (
        <>
          {/* title */}
          <Flex
            w={'full'}
            alignItems={'center'}
            justifyContent={'center'}
            px={6}
            py={'16px'}
            borderBottom={'1px solid'}
            borderColor={'myGray.150'}
            position={'relative'}
          >
            <Box color={'myGray.900'} fontWeight={'medium'} fontSize={'16px'}>
              {isPc ? t('common:chat.quote_detail_title') : t('common:core.chat.Quote')}
            </Box>

            <IconButton
              aria-label={t('common:Close')}
              variant={'transparentBase'}
              position={'absolute'}
              right={4}
              minW={'32px'}
              h={'32px'}
              borderRadius={'sm'}
              _hover={{
                bg: 'myGray.100'
              }}
              _focusVisible={{ boxShadow: 'outline' }}
              icon={<MyIcon name="common/closeLight" color={'myGray.900'} w={4} />}
              onClick={onClose}
            />
          </Flex>

          {!isPc && (
            <Box px={'12px'} py={'10px'} borderBottom={'1px solid'} borderColor={'myGray.150'}>
              <FillRowTabs<MobileQuoteTab>
                w={'full'}
                outerPadding="4px"
                outerHeight="40px"
                itemHeight="32px"
                labelSize="16px"
                list={[
                  {
                    label: t('common:chat.quote_detail_title'),
                    value: 'detail'
                  },
                  {
                    label: t('chat:quote_source_title'),
                    value: 'source'
                  }
                ]}
                value={mobileTab}
                onChange={setMobileTab}
              />
            </Box>
          )}
        </>
      )}

      {singleQuote && (
        <IconButton
          aria-label={t('common:Close')}
          variant={'transparentBase'}
          position={'absolute'}
          top={2}
          right={4}
          zIndex={1}
          minW={'32px'}
          h={'32px'}
          borderRadius={'sm'}
          _hover={{
            bg: 'myGray.100'
          }}
          _focusVisible={{ boxShadow: 'outline' }}
          icon={<MyIcon name="common/closeLight" color={'myGray.900'} w={4} />}
          onClick={onClose}
        />
      )}

      {/* quote list */}
      {singleQuote || isPc || mobileTab === 'detail' ? quoteDetailList : quoteSourceList}

      {!singleQuote && (
        <Box px={5} py={3}>
          <Flex fontSize={'mini'} color={'myGray.500'} justifyContent={'center'}>
            {t('chat:quote_result_notice')}
          </Flex>
        </Box>
      )}
    </Flex>
  );
};

export default QuoteReader;
