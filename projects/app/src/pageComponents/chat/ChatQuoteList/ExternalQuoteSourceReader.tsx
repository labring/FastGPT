import React, { useMemo, useState } from 'react';
import { Box, Button, Flex, IconButton, Link } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import Markdown from '@/components/Markdown';
import type { GetExternalQuoteSourceDataProps } from '@/web/core/chat/context/chatItemContext';
import { getExternalQuoteSource } from '@/web/core/chat/record/api';
import { getChatAuthTargetInput } from '@/web/core/chat/utils';

const PAGE_SIZE = 20;

const MARKDOWN_COMPACT_SX = {
  '.markdown, .markdown *': { fontSize: '12px' }
} as const;

const HEADER_ICON_BTN_PROPS = {
  variant: 'transparentBase' as const,
  boxSize: '28px',
  minW: '28px',
  borderRadius: '6px',
  _hover: { bg: 'myGray.100' },
  _focusVisible: { boxShadow: 'outline' }
};

/**
 * 外部知识库引用原文按需阅读器：
 * - 复用右侧抽屉交互形态，不提供任何本地编辑/导出入口；
 * - 按插件返回形态自适应渲染 `chunks`（分页 + 命中分块高亮）、`text`（Markdown）与 `url`（安全外链）；
 * - 若上游插件已停用或请求失败，通过全局 Toast 报错提示，抽屉内直接回退展示本次命中的引用快照。
 */
const ExternalQuoteSourceReader = ({
  rawSearch,
  metadata,
  onClose,
  onBack
}: {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetExternalQuoteSourceDataProps;
  onClose: () => void;
  onBack?: () => void;
}) => {
  const { t } = useTranslation();
  const { copyData } = useCopyData();
  const [page, setPage] = useState(1);

  const chatAuthTarget = useMemo(() => getChatAuthTargetInput(metadata), [metadata]);

  const matchedSnapshotQuotes = useMemo(() => {
    const normalizedDatasetId = normalizeEntityId(metadata.datasetId);
    return rawSearch.filter(
      (item) =>
        item.isExternalDataset &&
        normalizeEntityId(item.datasetId) === normalizedDatasetId &&
        (item.remoteDocumentId === metadata.remoteDocumentId ||
          item.collectionId === metadata.collectionId)
    );
  }, [metadata.collectionId, metadata.datasetId, metadata.remoteDocumentId, rawSearch]);

  const { hitRemoteChunkIds, hitChunkIndices } = useMemo(() => {
    const ids = new Set<string>();
    const indices = new Set<number>();
    for (const item of matchedSnapshotQuotes) {
      const meta =
        item.metadata && typeof item.metadata === 'object'
          ? (item.metadata as Record<string, unknown>)
          : undefined;
      if (typeof meta?.remoteChunkId === 'string' && meta.remoteChunkId.trim()) {
        ids.add(meta.remoteChunkId.trim());
      }
      if (typeof item.chunkIndex === 'number') {
        indices.add(item.chunkIndex);
      }
    }
    return { hitRemoteChunkIds: ids, hitChunkIndices: indices };
  }, [matchedSnapshotQuotes]);

  const {
    data: sourceData,
    loading,
    error
  } = useRequest(
    () =>
      getExternalQuoteSource({
        ...chatAuthTarget,
        chatId: metadata.chatId,
        chatItemDataId: metadata.chatItemDataId,
        datasetId: metadata.datasetId,
        documentId: metadata.remoteDocumentId,
        ...(metadata.quoteId ? { quoteId: metadata.quoteId } : {}),
        page,
        pageSize: PAGE_SIZE
      }),
    {
      refreshDeps: [
        chatAuthTarget,
        metadata.chatId,
        metadata.chatItemDataId,
        metadata.datasetId,
        metadata.remoteDocumentId,
        metadata.quoteId,
        page
      ],
      manual: false,
      errorToast: t('chat:external_source_load_failed')
    }
  );

  const headerTitle = sourceData?.title || metadata.sourceName || t('common:unknow_source');
  const externalLinkUrl =
    (sourceData?.kind === 'url'
      ? sourceData.url
      : sourceData && 'sourceUrl' in sourceData
        ? sourceData.sourceUrl
        : undefined) || metadata.sourceUrl;

  const renderEmptyState = () => (
    <Flex
      flex={'1 0 0'}
      h={'full'}
      flexDirection={'column'}
      gap={1}
      justifyContent={'center'}
      alignItems={'center'}
    >
      <Box border={'1px dashed'} borderColor={'myGray.400'} p={2} borderRadius={'full'}>
        <MyIcon name={'common/fileNotFound'} />
      </Box>
      <Box fontSize={'sm'} color={'myGray.500'}>
        {t('chat:chat.quote.No Data')}
      </Box>
    </Flex>
  );

  const renderBodyContent = () => {
    if (error) {
      if (matchedSnapshotQuotes.length === 0) {
        return renderEmptyState();
      }
      return (
        <Flex flexDir={'column'} gap={2}>
          <Box fontSize={'xs'} fontWeight={500} color={'myGray.600'}>
            {t('chat:external_source_fallback_snapshot')}
          </Box>
          {matchedSnapshotQuotes.map((item) => (
            <Box
              key={item.id}
              p={'12px'}
              borderRadius={'6px'}
              border={'1px solid'}
              borderColor={'myGray.200'}
              bg={'white'}
              fontSize={'12px'}
              sx={MARKDOWN_COMPACT_SX}
            >
              <Markdown source={item.q || ''} />
            </Box>
          ))}
        </Flex>
      );
    }

    if (!sourceData) return null;

    if (sourceData.kind === 'text') {
      return (
        <Box
          p={'12px'}
          position={'relative'}
          borderRadius={'6px'}
          border={'1px solid'}
          borderColor={'myGray.200'}
          bg={'white'}
          fontSize={'13px'}
          wordBreak={'break-word'}
        >
          <Flex justifyContent={'flex-end'} mb={2}>
            <Button
              size={'xs'}
              variant={'whiteBase'}
              leftIcon={<MyIcon name={'copy'} w={'13px'} />}
              onClick={() => copyData(sourceData.content)}
            >
              {t('common:Copy')}
            </Button>
          </Flex>
          <Markdown source={sourceData.content} />
        </Box>
      );
    }

    if (sourceData.kind === 'url') {
      return (
        <Flex
          h={'full'}
          flexDirection={'column'}
          gap={3}
          justifyContent={'center'}
          alignItems={'center'}
          px={4}
          textAlign={'center'}
        >
          <Box fontSize={'sm'} color={'myGray.700'}>
            {headerTitle}
          </Box>
          <Button
            as={Link}
            href={sourceData.url}
            isExternal
            rel={'noopener noreferrer'}
            size={'sm'}
            rightIcon={<MyIcon name={'common/link'} w={'14px'} />}
          >
            {t('chat:external_source_open_link')}
          </Button>
        </Flex>
      );
    }

    if (sourceData.chunks.length === 0) {
      return renderEmptyState();
    }

    return (
      <Flex flexDir={'column'} gap={'12px'}>
        {sourceData.chunks.map((chunk, idx) => {
          const isHit =
            (chunk.id && hitRemoteChunkIds.has(chunk.id)) ||
            (hitRemoteChunkIds.size === 0 &&
              typeof chunk.chunkIndex === 'number' &&
              hitChunkIndices.has(chunk.chunkIndex));

          return (
            <Box
              key={chunk.id || `${page}-${idx}`}
              p={'12px'}
              position={'relative'}
              borderRadius={'6px'}
              border={'1px solid'}
              borderColor={isHit ? 'primary.500' : 'myGray.200'}
              bg={isHit ? 'primary.50' : 'white'}
              fontSize={'12px'}
              wordBreak={'break-word'}
              sx={MARKDOWN_COMPACT_SX}
              _hover={{ '& .hover-copy': { opacity: 1 } }}
              _focusWithin={{ '& .hover-copy': { opacity: 1 } }}
            >
              <Flex alignItems={'center'} justifyContent={'space-between'} mb={2} gap={2}>
                <Flex alignItems={'center'} gap={2} minW={0}>
                  <Box
                    as={'span'}
                    px={1.5}
                    py={0.5}
                    borderRadius={'xs'}
                    bg={isHit ? 'primary.100' : 'myGray.100'}
                    color={isHit ? 'primary.700' : 'myGray.600'}
                    fontSize={'11px'}
                    fontWeight={500}
                    flexShrink={0}
                  >
                    #{(chunk.chunkIndex ?? idx) + 1}
                  </Box>
                  {chunk.title && (
                    <MyTooltip label={chunk.title} showOnlyWhenOverflow>
                      <Box
                        fontSize={'12px'}
                        fontWeight={500}
                        color={'myGray.800'}
                        minW={0}
                        className={'textEllipsis'}
                      >
                        {chunk.title}
                      </Box>
                    </MyTooltip>
                  )}
                </Flex>
                {isHit && (
                  <Box
                    as={'span'}
                    px={1.5}
                    py={0.5}
                    borderRadius={'xs'}
                    bg={'primary.600'}
                    color={'white'}
                    fontSize={'10px'}
                    flexShrink={0}
                  >
                    {t('chat:external_source_hit_chunk')}
                  </Box>
                )}
              </Flex>
              <Markdown source={chunk.content} />
              <Flex
                className={'hover-copy'}
                position={'absolute'}
                bottom={2}
                right={3}
                opacity={0}
                transition={'opacity 0.15s'}
              >
                <MyTooltip label={t('common:Copy')}>
                  <IconButton
                    aria-label={t('common:Copy')}
                    size={'xs'}
                    minW={'24px'}
                    h={'24px'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    bg={'white'}
                    rounded={'sm'}
                    _hover={{ bg: 'myGray.50' }}
                    _focusVisible={{ opacity: 1, boxShadow: 'outline' }}
                    icon={<MyIcon name={'copy'} w={'14px'} color={'myGray.500'} />}
                    onClick={() => copyData(chunk.content)}
                  />
                </MyTooltip>
              </Flex>
            </Box>
          );
        })}
      </Flex>
    );
  };

  return (
    <MyBox display={'flex'} flexDirection={'column'} minH={'full'} h={'full'}>
      <Box>
        <Flex
          alignItems={'center'}
          h={'56px'}
          px={4}
          borderBottom={'1px solid'}
          borderColor={'myGray.150'}
        >
          {onBack && (
            <IconButton
              aria-label={t('common:back')}
              {...HEADER_ICON_BTN_PROPS}
              icon={<MyIcon name={'core/workflow/undo'} w={'16px'} color={'myGray.600'} />}
              onClick={onBack}
            />
          )}

          <MyTooltip label={headerTitle} showOnlyWhenOverflow>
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
              {headerTitle}
            </Box>
          </MyTooltip>

          <Flex alignItems={'center'} gap={'8px'}>
            {externalLinkUrl && isValidHttpUrl(externalLinkUrl) && (
              <MyTooltip label={t('chat:external_source_view')}>
                <Link
                  href={externalLinkUrl.trim()}
                  isExternal
                  rel={'noopener noreferrer'}
                  aria-label={t('chat:external_source_view')}
                  display={'inline-flex'}
                  alignItems={'center'}
                  justifyContent={'center'}
                  boxSize={'28px'}
                  borderRadius={'6px'}
                  _hover={{ bg: 'myGray.100' }}
                  _focusVisible={{ boxShadow: 'outline' }}
                >
                  <MyIcon name={'common/link'} color={'myGray.600'} w={'15px'} />
                </Link>
              </MyTooltip>
            )}
            <IconButton
              aria-label={t('common:Close')}
              {...HEADER_ICON_BTN_PROPS}
              icon={<MyIcon name={'common/closeLight'} color={'myGray.600'} w={'16px'} />}
              onClick={onClose}
            />
          </Flex>
        </Flex>
      </Box>

      <MyBox flex={'1 0 0'} h={0} minH={0} overflow={'auto'} p={'12px'} isLoading={loading}>
        {renderBodyContent()}
      </MyBox>

      {sourceData?.kind === 'chunks' && (page > 1 || sourceData.hasMore) && (
        <Flex
          px={4}
          py={2.5}
          borderTop={'1px solid'}
          borderColor={'myGray.150'}
          alignItems={'center'}
          justifyContent={'space-between'}
          fontSize={'xs'}
          color={'myGray.600'}
        >
          <Button
            size={'xs'}
            variant={'whiteBase'}
            isDisabled={page <= 1 || loading}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            {t('chat:external_source_prev_page')}
          </Button>
          <Box>
            {t('chat:external_source_page_info', {
              page,
              total: sourceData.total ?? '-'
            })}
          </Box>
          <Button
            size={'xs'}
            variant={'whiteBase'}
            isDisabled={!sourceData.hasMore || loading}
            onClick={() => setPage((p) => p + 1)}
          >
            {t('chat:external_source_next_page')}
          </Button>
        </Flex>
      )}

      <Box px={5} py={3}>
        <Flex fontSize={'mini'} justifyContent={'center'} color={'myGray.500'}>
          {t('chat:quote_result_notice')}
        </Flex>
      </Box>
    </MyBox>
  );
};

export default ExternalQuoteSourceReader;
