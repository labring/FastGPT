import { Box, Flex } from '@chakra-ui/react';
import { type SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import DownloadButton from './DownloadButton';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { downloadFetch } from '@/web/common/system/utils';
import { useMemo, useState } from 'react';
import { getDatasetPermission } from '@/web/core/dataset/api';
import NavButton from './NavButton';
import { useLinkedScroll } from '@fastgpt/web/hooks/useLinkedScroll';
import CollectionQuoteItem from './CollectionQuoteItem';
import { type GetCollectionQuoteDataProps } from '@/web/core/chat/context/chatItemContext';
import { useUserStore } from '@/web/support/user/useUserStore';
import { getCollectionQuote } from '@/web/core/chat/record/api';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { getCollectionSourceAndOpen } from '@/web/core/dataset/hooks/readCollectionSource';
import { useContextSelector } from 'use-context-selector';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { getChatAuthTargetInput } from '@/web/core/chat/utils';
import type { LinkedPaginationProps } from '@fastgpt/global/openapi/api';
import type { GetCollectionQuoteBodyType } from '@fastgpt/global/openapi/core/chat/record/api';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

const CollectionReader = ({
  rawSearch,
  metadata,
  singleQuote = false,
  onClose,
  onBack
}: {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetCollectionQuoteDataProps;
  singleQuote?: boolean;
  onClose: () => void;
  onBack?: () => void;
}) => {
  const { t } = useTranslation();
  const router = useRouter();
  const { userInfo } = useUserStore();

  const canDownloadSource = useContextSelector(ChatItemContext, (v) => v.canDownloadSource);

  const { collectionId, datasetId, chatItemDataId, sourceId, sourceName, quoteId } = metadata;
  const chatAuthTarget = useMemo(() => getChatAuthTargetInput(metadata), [metadata]);
  const [selectedQuote, setSelectedQuote] = useState<{ sourceQuoteId?: string; id: string }>();

  // Get dataset permission
  const { data: datasetData } = useRequest(async () => await getDatasetPermission(datasetId), {
    manual: !userInfo || !datasetId,
    refreshDeps: [datasetId, userInfo]
  });

  const normalizedCollectionId = normalizeEntityId(collectionId);
  const filterResults = useMemo(() => {
    return rawSearch
      .filter((item) => normalizeEntityId(item.collectionId) === normalizedCollectionId)
      .sort((a, b) => {
        const chunkDiff = (a.chunkIndex || 0) - (b.chunkIndex || 0);
        if (chunkDiff !== 0) return chunkDiff;

        return a.id.localeCompare(b.id);
      });
  }, [normalizedCollectionId, rawSearch]);

  const quoteIndex = useMemo(() => {
    const selectedQuoteId =
      selectedQuote && selectedQuote.sourceQuoteId === quoteId ? selectedQuote.id : quoteId;
    if (!selectedQuoteId) return 0;

    const normalizedSelectedId = normalizeEntityId(selectedQuoteId);
    return Math.max(
      filterResults.findIndex((item) => normalizeEntityId(item.id) === normalizedSelectedId),
      0
    );
  }, [filterResults, quoteId, selectedQuote]);

  const setQuoteIndex = (index: number) => {
    const nextQuote = filterResults[index];
    if (!nextQuote) return;

    setSelectedQuote({
      sourceQuoteId: quoteId,
      id: nextQuote.id
    });
  };

  const currentQuoteItem = useMemo(() => {
    const item = filterResults[quoteIndex];
    if (item) {
      return {
        id: item.id,
        anchor: item.chunkIndex,
        score: item.score
      };
    }
  }, [filterResults, quoteIndex]);

  // Get quote list
  const params = useMemo(
    () => ({
      collectionId,
      ...chatAuthTarget,
      chatId: metadata.chatId,
      chatItemDataId
    }),
    [chatAuthTarget, chatItemDataId, collectionId, metadata.chatId]
  );

  const {
    dataList: datasetDataList,
    isLoading,
    isInitialLoading,
    ScrollData,
    itemRefs,
    loadInitData
  } = useLinkedScroll(
    (data: LinkedPaginationProps<GetCollectionQuoteBodyType, number>) => getCollectionQuote(data),
    {
      params,
      currentData: currentQuoteItem,
      enablePagination: !singleQuote
    }
  );

  const normalizedCurrentQuoteId = currentQuoteItem?.id
    ? normalizeEntityId(currentQuoteItem.id)
    : undefined;

  const isDeleted = useMemo(
    () =>
      !isLoading &&
      !datasetDataList.find((item) => normalizeEntityId(item._id) === normalizedCurrentQuoteId),
    [datasetDataList, normalizedCurrentQuoteId, isLoading]
  );

  const formatedDataList = useMemo(() => {
    // 分块接口会同时返回锚点前后的数据，单条模式只保留当前引用对应的分块。
    const visibleDataList = singleQuote
      ? datasetDataList.filter((item) => normalizeEntityId(item._id) === normalizedCurrentQuoteId)
      : datasetDataList;

    return visibleDataList.map((item) => {
      const normalizedItemId = normalizeEntityId(item._id);
      const isCurrentSelected = normalizedCurrentQuoteId === normalizedItemId;
      const quoteIndex = filterResults.findIndex(
        (res) => normalizeEntityId(res.id) === normalizedItemId
      );

      return {
        ...item,
        isCurrentSelected,
        quoteIndex
      };
    });
  }, [normalizedCurrentQuoteId, datasetDataList, filterResults, singleQuote]);

  // 仅当集合存在关联源文件/链接时展示“打开原文”，空白数据集与图片集无对应原始文件。
  const hasRawSource = useMemo(
    () => Boolean(sourceId?.trim() || filterResults.some((item) => Boolean(item.sourceId?.trim()))),
    [filterResults, sourceId]
  );

  const canShowSourceActions = useMemo(
    () =>
      canDownloadSource &&
      !!metadata.chatId &&
      !!chatItemDataId &&
      !!(
        chatAuthTarget.appId ||
        chatAuthTarget.skillId ||
        (chatAuthTarget.outLinkAuthData?.shareId && chatAuthTarget.outLinkAuthData.outLinkUid)
      ),
    [canDownloadSource, chatAuthTarget, chatItemDataId, metadata.chatId]
  );

  const { runAsync: handleDownload } = useRequest(async () => {
    if (!canShowSourceActions) return;

    await downloadFetch({
      url: '/api/core/dataset/collection/export',
      filename: 'data.xlsx',
      body: {
        ...chatAuthTarget,
        chatId: metadata.chatId,
        chatItemDataId,
        collectionId
      }
    });
  });

  const handleRead = getCollectionSourceAndOpen({
    ...chatAuthTarget,
    chatId: metadata.chatId,
    chatItemDataId,
    collectionId
  });

  return (
    <MyBox display={'flex'} flexDirection={'column'} minH={'full'} h={'full'}>
      {/* title */}
      <Box>
        <Flex
          alignItems={'center'}
          h={'56px'}
          px={4}
          borderBottom={'1px solid'}
          borderColor={'myGray.150'}
        >
          {onBack && (
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              boxSize={'28px'}
              borderRadius={'6px'}
              cursor={'pointer'}
              _hover={{ bg: 'myGray.100' }}
              onClick={onBack}
            >
              <MyIcon name={'core/workflow/undo'} w={'16px'} color={'myGray.600'} />
            </Flex>
          )}

          <Box
            flex={1}
            minW={0}
            mx={3}
            textAlign={'center'}
            className={'textEllipsis'}
            wordBreak={'break-all'}
            fontSize={'16px'}
            lineHeight={'24px'}
            color={'myGray.900'}
            fontWeight={500}
          >
            {sourceName || t('common:unknow_source')}
          </Box>

          <Flex alignItems={'center'} gap={'8px'}>
            {canShowSourceActions && (
              <DownloadButton
                onDownload={handleDownload}
                onRead={hasRawSource ? handleRead : undefined}
                onRouteToDataset={
                  !!userInfo && datasetData?.permission?.hasReadPer
                    ? () => {
                        router.push(
                          `/dataset/detail?datasetId=${datasetId}&currentTab=dataCard&collectionId=${collectionId}`
                        );
                      }
                    : undefined
                }
              />
            )}
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              boxSize={'28px'}
              borderRadius={'6px'}
              cursor={'pointer'}
              _hover={{ bg: 'myGray.100' }}
              onClick={onClose}
            >
              <MyIcon name={'common/closeLight'} color={'myGray.600'} w={'16px'} />
            </Flex>
          </Flex>
        </Flex>
      </Box>

      {/* header control */}
      {!singleQuote && datasetDataList.length > 0 && (
        <Flex
          w={'full'}
          h={'56px'}
          px={4}
          gap={3}
          alignItems={'center'}
          borderBottom={'1px solid'}
          borderColor={'myGray.150'}
        >
          {/* 引用序号 */}
          <Flex fontSize={'16px'} lineHeight={'24px'} alignItems={'center'} gap={1}>
            <Box as={'span'} color={'myGray.900'}>
              {t('common:core.chat.Quote')} {quoteIndex + 1}
            </Box>
            <Box as={'span'} color={'myGray.500'}>
              /
            </Box>
            <Box as={'span'} color={'myGray.500'}>
              {filterResults.length}
            </Box>
          </Flex>

          {isDeleted ? (
            <Flex
              gap={1}
              borderRadius={'sm'}
              py={1}
              px={2}
              color={'red.600'}
              bg={'red.50'}
              alignItems={'center'}
              fontSize={'11px'}
            >
              <MyIcon name="common/info" w={'14px'} color={'red.600'} />
              {t('chat:chat.quote.deleted')}
            </Flex>
          ) : null}

          <Box flex={1} />

          {/* 检索按钮 */}
          <Flex gap={'8px'}>
            <NavButton
              direction="up"
              isDisabled={quoteIndex === 0}
              onClick={() => setQuoteIndex(quoteIndex - 1)}
            />
            <NavButton
              direction="down"
              isDisabled={quoteIndex === filterResults.length - 1}
              onClick={() => setQuoteIndex(quoteIndex + 1)}
            />
          </Flex>
        </Flex>
      )}

      {/* quote list */}
      {isLoading || formatedDataList.length > 0 ? (
        <MyBox
          flex={'1 0 0'}
          h={0}
          minH={0}
          position={'relative'}
          overflow={'hidden'}
          isLoading={isInitialLoading}
        >
          <ScrollData p={'12px'}>
            <Flex flexDir={'column'} gap={'12px'}>
              {formatedDataList.map((item) => (
                <CollectionQuoteItem
                  key={item._id}
                  quoteRefs={itemRefs as React.MutableRefObject<Map<string, HTMLDivElement | null>>}
                  quoteIndex={item.quoteIndex}
                  setQuoteIndex={setQuoteIndex}
                  refreshList={() => loadInitData({ scrollWhenFinish: false, refresh: true })}
                  updated={item.updated}
                  isCurrentSelected={item.isCurrentSelected}
                  q={item.q}
                  a={item.a}
                  dataId={item._id}
                  collectionId={collectionId}
                  canEdit={!!userInfo && !!datasetData?.permission?.hasWritePer}
                  alwaysShowCopy={singleQuote}
                />
              ))}
            </Flex>
          </ScrollData>
        </MyBox>
      ) : (
        <Flex
          flex={'1 0 0'}
          flexDirection={'column'}
          gap={1}
          justifyContent={'center'}
          alignItems={'center'}
        >
          <Box border={'1px dashed'} borderColor={'myGray.400'} p={2} borderRadius={'full'}>
            <MyIcon name="common/fileNotFound" />
          </Box>
          <Box fontSize={'sm'} color={'myGray.500'}>
            {t('chat:chat.quote.No Data')}
          </Box>
        </Flex>
      )}

      {!singleQuote && (
        <Box px={5} py={3}>
          <Flex fontSize={'mini'} justifyContent={'center'} color={'myGray.500'}>
            {t('chat:quote_result_notice')}
          </Flex>
        </Box>
      )}
    </MyBox>
  );
};

export default CollectionReader;
