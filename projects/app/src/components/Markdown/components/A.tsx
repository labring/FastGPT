import {
  Button,
  Link,
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverBody,
  PopoverArrow,
  Box,
  Flex,
  useDisclosure
} from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { useTranslation } from 'next-i18next';
import React, { useMemo } from 'react';
import { getQuoteData } from '@/web/core/dataset/api/data';
import { getExternalQuoteChunks } from '@/web/core/chat/record/api';
import { resolveExternalQuoteChunkDisplay } from '@/web/core/chat/record/externalQuote';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import Markdown from '..';
import { getCollectionIcon } from '@fastgpt/global/core/dataset/utils';
import { isObjectId } from '@fastgpt/global/common/string/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isSafeHref } from '@fastgpt/global/common/string/url';
import type { ResolvedChatAuthTargetInput } from '@/web/core/chat/type';

type MarkdownChatAuthData = ResolvedChatAuthTargetInput & {
  chatId: string;
  chatItemDataId: string;
};

export type ExternalCiteQuoteData = {
  id: string;
  sourceName?: string;
  sourceId?: string;
  datasetId?: string;
  collectionId?: string;
  canReadExternalChunk?: boolean;
  canReadExternalSource?: boolean;
  canDownloadExternalSource?: boolean;
  remoteDocumentId?: string;
};

export type AProps = {
  /** 快捷问题点击由渲染方处理；未提供时空链接只展示文本。 */
  onSendQuestion?: (text: string) => void;
  chatAuthData?: MarkdownChatAuthData;
  allowedCitationIds?: Set<string>;
  /** 第三方只读知识库引用元信息（按 chunk id 索引），悬浮预览按能力声明走按需透传接口或提示不支持，绝不请求本地 getQuoteData。 */
  externalQuoteMap?: Map<string, ExternalCiteQuoteData>;
  onOpenCiteModal?: (e?: {
    collectionId?: string;
    sourceId?: string;
    sourceName?: string;
    datasetId?: string;
    quoteId?: string;
    singleQuote?: boolean;
  }) => void;
};

const EmptyHrefLink = function EmptyHrefLink({
  content,
  onSendQuestion
}: { content: string } & Pick<AProps, 'onSendQuestion'>) {
  const { t } = useTranslation();
  if (!onSendQuestion) return <Box as="span">{content}</Box>;
  return (
    <MyTooltip label={t('common:core.chat.markdown.Quick Question')}>
      <Button
        variant={'whitePrimary'}
        size={'xs'}
        borderRadius={'md'}
        my={1}
        onClick={() => onSendQuestion(content)}
      >
        {content}
      </Button>
    </MyTooltip>
  );
};

const getLinkTextContent = (children: React.ReactNode): string => {
  if (children === undefined || children === null || typeof children === 'boolean') return '';
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(getLinkTextContent).join('');

  if (React.isValidElement<{ children?: React.ReactNode }>(children)) {
    return getLinkTextContent(children.props.children);
  }

  return '';
};

const CiteLink = React.memo(function CiteLink({
  id,
  chatAuthData,
  externalQuoteMap,
  onOpenCiteModal,
  showAnimation
}: { id: string; showAnimation?: boolean } & AProps) {
  const { t } = useTranslation();
  const { isPc } = useSystem();
  const externalQuote = externalQuoteMap?.get(id);

  const { isOpen, onOpen, onClose } = useDisclosure();
  const {
    data: datasetCiteData,
    loading,
    runAsync: getQuoteDataById
  } = useRequest((id: string) => getQuoteData({ id, ...chatAuthData }), {
    manual: true
  });
  const {
    data: externalChunkItem,
    loading: externalLoading,
    error: externalError,
    runAsync: getExternalChunkById
  } = useRequest(
    async (quoteId: string) => {
      if (!chatAuthData) return undefined;
      const res = await getExternalQuoteChunks({
        ...chatAuthData,
        quoteIds: [quoteId]
      });
      return res.items[0];
    },
    {
      manual: true
    }
  );
  const isExternalQuote = Boolean(externalQuote);
  const canReadExternalChunk = Boolean(externalQuote?.canReadExternalChunk);
  const isContentLoading = (isExternalQuote ? externalLoading : loading) || showAnimation;
  const externalDisplay = useMemo(() => {
    if (!isExternalQuote) return { content: '', statusTipKey: undefined };
    return resolveExternalQuoteChunkDisplay({
      canReadExternalChunk,
      fetchedChunk: externalChunkItem,
      hasError: Boolean(externalError),
      hasAuth: Boolean(chatAuthData),
      isLoading: externalLoading
    });
  }, [
    canReadExternalChunk,
    chatAuthData,
    externalChunkItem,
    externalError,
    externalLoading,
    isExternalQuote
  ]);
  const externalStatusMessage = externalDisplay.statusTipKey
    ? t(externalDisplay.statusTipKey)
    : undefined;
  const sourceData = useMemo(
    () =>
      externalQuote
        ? {
            sourceId: externalQuote.sourceId ?? '',
            sourceName: externalQuote.sourceName ?? ''
          }
        : getCollectionSourceData(datasetCiteData?.collection),
    [datasetCiteData?.collection, externalQuote]
  );
  const icon = useMemo(
    () =>
      getCollectionIcon({
        type: datasetCiteData?.collection.type,
        name: sourceData.sourceName,
        sourceId: sourceData.sourceId
      }),
    [datasetCiteData?.collection.type, sourceData]
  );

  const handleOpenMobileQuote = () => {
    onOpenCiteModal?.({
      quoteId: id,
      singleQuote: true
    });
  };

  if (!externalQuote && !isObjectId(id)) {
    return <></>;
  }

  const citeButton = (
    <Button
      variant={'unstyled'}
      display={'inline-flex'}
      minH={0}
      minW={0}
      ml={'4px'}
      boxSize={'20px'}
      p={'4px'}
      borderRadius={'full'}
      bg={'myGray.150'}
      alignItems={'center'}
      justifyContent={'center'}
      cursor={'pointer'}
      aria-label={t('common:chat.quote_detail_title')}
      onClick={!isPc ? handleOpenMobileQuote : undefined}
      _hover={{
        '.cite-link-icon': {
          color: 'primary.600'
        }
      }}
    >
      <MyIcon
        className="cite-link-icon"
        name={'common/link'}
        w={'12px'}
        h={'12px'}
        color={'myGray.400'}
      />
    </Button>
  );

  if (!isPc) {
    return onOpenCiteModal ? citeButton : null;
  }

  return (
    <Popover
      isLazy
      direction="rtl"
      placement="bottom"
      strategy={'fixed'}
      isOpen={isOpen}
      onClose={onClose}
      onOpen={() => {
        onOpen();
        if (showAnimation) return;
        if (externalQuote) {
          if (
            canReadExternalChunk &&
            chatAuthData &&
            externalChunkItem?.status !== 'ok' &&
            !externalLoading
          ) {
            void getExternalChunkById(id);
          }
          return;
        }
        getQuoteDataById(id);
      }}
      trigger={'hover'}
      gutter={4}
    >
      <PopoverTrigger>{citeButton}</PopoverTrigger>
      <PopoverContent boxShadow={'lg'} w={'368px'} maxW={'90vw'} py={4}>
        <MyBox isLoading={isContentLoading}>
          <PopoverArrow />
          <PopoverBody py={0} px={0} fontSize={'sm'}>
            <Flex px={4} pb={1} alignItems={'center'} justifyContent={'space-between'} gap={2}>
              <Box
                alignItems={'center'}
                fontSize={'xs'}
                border={'sm'}
                borderRadius={'sm'}
                overflow={'hidden'}
                display={'inline-flex'}
                height={6}
                minW={0}
              >
                <Flex px={1.5} alignItems={'center'} minW={0}>
                  <MyIcon name={icon as any} mr={1} flexShrink={0} w={'12px'} />
                  <Box
                    className={'textEllipsis'}
                    wordBreak={'break-all'}
                    flex={'1 0 0'}
                    minW={0}
                    fontSize={'mini'}
                    color={'myGray.900'}
                  >
                    {sourceData.sourceName}
                  </Box>
                </Flex>
              </Box>
              <Button
                variant={'ghost'}
                color={'primary.600'}
                size={'xs'}
                flexShrink={0}
                onClick={() => {
                  onClose();
                  onOpenCiteModal?.({
                    quoteId: id,
                    sourceId: sourceData.sourceId,
                    sourceName: sourceData.sourceName,
                    datasetId: externalQuote?.datasetId ?? datasetCiteData?.collection.datasetId,
                    collectionId: externalQuote?.collectionId ?? datasetCiteData?.collection._id
                  });
                }}
              >
                {t('chat:view_all_citations')}
              </Button>
            </Flex>
            <Box
              minH={isContentLoading ? '80px' : undefined}
              maxH={'240px'}
              overflowY={'auto'}
              px={4}
            >
              {isExternalQuote ? (
                externalStatusMessage ? (
                  <Box py={2} fontSize={'xs'} color={'myGray.500'}>
                    {externalStatusMessage}
                  </Box>
                ) : externalDisplay.content ? (
                  <Markdown source={externalDisplay.content} />
                ) : null
              ) : (
                <>
                  <Markdown source={datasetCiteData?.q} />
                  {datasetCiteData?.a && <Markdown source={datasetCiteData?.a} />}
                </>
              )}
            </Box>
          </PopoverBody>
        </MyBox>
      </PopoverContent>
    </Popover>
  );
});

const A = ({
  children,
  chatAuthData,
  allowedCitationIds,
  externalQuoteMap,
  onOpenCiteModal,
  onSendQuestion,
  showAnimation,
  ...props
}: AProps & {
  children: any;
  showAnimation: boolean;
  [key: string]: any;
}) => {
  const content = useMemo(() => getLinkTextContent(children), [children]);

  // empty href link
  if (!props.href && typeof children?.[0] === 'string') {
    return <EmptyHrefLink content={content} onSendQuestion={onSendQuestion} />;
  }

  // Cite
  if (
    (props.href?.startsWith('CITE') || props.href?.startsWith('QUOTE')) &&
    typeof content === 'string'
  ) {
    const normalizedId = normalizeEntityId(content);
    if (
      allowedCitationIds &&
      !allowedCitationIds.has(content) &&
      !allowedCitationIds.has(normalizedId)
    ) {
      return null;
    }

    return (
      <CiteLink
        id={normalizedId}
        chatAuthData={chatAuthData}
        externalQuoteMap={externalQuoteMap}
        onOpenCiteModal={onOpenCiteModal}
        showAnimation={showAnimation}
      />
    );
  }

  if (!isSafeHref(props.href)) {
    return <Box as={'span'}>{children || props?.href}</Box>;
  }

  return <Link {...props}>{children || props?.href}</Link>;
};

export default React.memo(A);
