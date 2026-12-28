import React, { useMemo, useState } from 'react';
import { Button, Flex, useDisclosure, Box } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import type { ToolCiteLinksType } from '@fastgpt/global/core/chat/type';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import dynamic from 'next/dynamic';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getCollectionIcon } from '@fastgpt/global/core/dataset/utils';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import type { ChatSiteItemType } from '../type';
import { addStatisticalDataToHistoryItem } from '@/global/core/chat/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { useSize } from 'ahooks';
import { useContextSelector } from 'use-context-selector';
import { ChatBoxContext } from '../Provider';
import {
  ChatItemContext,
  type OnOpenCiteModalProps
} from '@/web/core/chat/context/chatItemContext';

export type CitationRenderItem = {
  type: 'dataset' | 'link';
  key: string;
  displayText: string;
  icon?: string;
  disabled?: boolean;
  tooltip?: string;
  onClick?: () => any;
};

const WholeResponseModal = dynamic(() => import('../../../components/WholeResponseModal'));

const CitationListCard = React.memo(function CitationListCard({
  items,
  onOpenAll
}: {
  items: CitationRenderItem[];
  onOpenAll: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<boolean>(false);
  const cardContentRef = React.useRef<HTMLDivElement>(null);
  const cardContentSize = useSize(cardContentRef);
  const collapsedMaxHeight = 80;
  const isOverflow = (cardContentSize?.height || 0) > collapsedMaxHeight;

  if (items.length === 0) return null;

  return (
    <>
      <Box
        display={['none', 'block']}
        mt={3}
        w={'100%'}
        border={'1px solid'}
        borderColor={'myGray.200'}
        borderRadius={'12px'}
        bg={'white'}
        overflow={'hidden'}
        _hover={{
          background: 'linear-gradient(0deg, #FFF 56.25%, #F7F8FA 100%)'
        }}
      >
        <Box
          position={'relative'}
          maxH={!expanded && isOverflow ? `${collapsedMaxHeight}px` : 'none'}
          overflow={'hidden'}
          p={'8px'}
        >
          <Box ref={cardContentRef}>
            <Flex h={'28px'} alignItems={'center'} justifyContent={'space-between'} px={'8px'}>
              <MyTooltip label={t('chat:view_citations')}>
                <Flex
                  alignItems={'center'}
                  gap={'6px'}
                  color={'myGray.600'}
                  fontSize={'14px'}
                  lineHeight={'20px'}
                  fontWeight={500}
                  cursor={'pointer'}
                  _hover={{
                    color: 'primary.600',
                    '.citation-count': {
                      color: 'primary.600'
                    },
                    '.citation-arrow': {
                      color: 'primary.600'
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenAll();
                  }}
                >
                  <Box>
                    {t('chat:citation_card_prefix')}
                    <Box as={'span'} className="citation-count" color={'myGray.900'}>
                      {items.length}
                    </Box>
                    {t('chat:citation_card_suffix')}
                  </Box>
                  <MyIcon
                    className="citation-arrow"
                    name={'common/arrowRight'}
                    w={'14px'}
                    color={'myGray.400'}
                    transform={'rotate(-45deg)'}
                  />
                </Flex>
              </MyTooltip>

              {isOverflow && (
                <MyIcon
                  name={expanded ? 'core/chat/chevronUp' : 'core/chat/chevronDown'}
                  w={'16px'}
                  color={'myGray.500'}
                  cursor={'pointer'}
                  _hover={{ color: 'primary.600' }}
                  onClick={() => setExpanded((state) => !state)}
                />
              )}
            </Flex>

            <Flex mt={'4px'} flexWrap={'wrap'} gap={'4px'}>
              {items.map((item) => {
                const isUnavailable = Boolean(item.disabled || !item.onClick);
                const actionTooltip = item.tooltip ?? t('common:core.chat.quote.Read Quote');
                return (
                  <MyTooltip key={item.key} label={actionTooltip} placement={'top'}>
                    <Button
                      type={'button'}
                      variant={'unstyled'}
                      display={'inline-flex'}
                      alignItems={'center'}
                      minW={0}
                      w={'max-content'}
                      maxW={'100%'}
                      h={'auto'}
                      px={'8px'}
                      py={'6px'}
                      borderRadius={'8px'}
                      bg={'myGray.50'}
                      color={isUnavailable ? 'myGray.600' : 'myGray.900'}
                      fontSize={'14px'}
                      lineHeight={'20px'}
                      fontWeight={'normal'}
                      cursor={isUnavailable ? 'default' : 'pointer'}
                      aria-disabled={isUnavailable || undefined}
                      aria-label={
                        item.tooltip ? `${item.displayText} (${item.tooltip})` : item.displayText
                      }
                      _hover={isUnavailable ? undefined : { bg: 'myGray.100' }}
                      _focusVisible={{ boxShadow: 'outline' }}
                      onClick={
                        isUnavailable
                          ? undefined
                          : (e) => {
                              e.stopPropagation();
                              item.onClick?.();
                            }
                      }
                    >
                      <MyIcon name={item.icon as any} mr={2} flexShrink={0} w={'14px'} />
                      <MyTooltip label={item.displayText} showOnlyWhenOverflow placement={'bottom'}>
                        <Box className={'textEllipsis'} minW={0}>
                          {item.displayText}
                        </Box>
                      </MyTooltip>
                    </Button>
                  </MyTooltip>
                );
              })}
            </Flex>
          </Box>

          {!expanded && isOverflow && (
            <Box
              position={'absolute'}
              left={0}
              right={0}
              bottom={0}
              h={'32px'}
              zIndex={1}
              bgGradient={'linear(to-b, rgba(255,255,255,0), rgba(255,255,255,1.0))'}
              pointerEvents={'none'}
            />
          )}
        </Box>
      </Box>

      <Flex
        display={['inline-flex', 'none']}
        mt={3}
        alignItems={'center'}
        gap={'4px'}
        color={'primary.600'}
        fontSize={'14px'}
        lineHeight={'20px'}
        fontWeight={500}
        cursor={'pointer'}
        onClick={(e) => {
          e.stopPropagation();
          onOpenAll();
        }}
      >
        <MyIcon name={'common/link'} w={'16px'} h={'16px'} color={'primary.600'} />
        <Box>{t('chat:citation_card_title', { num: items.length })}</Box>
      </Flex>
    </>
  );
});

const ResponseTags = ({
  showTags,
  historyItem,
  onOpenCiteModal,
  showFooterMeta = true
}: {
  showTags: boolean;
  historyItem: ChatSiteItemType;
  onOpenCiteModal: (e?: OnOpenCiteModalProps) => void;
  showFooterMeta?: boolean;
}) => {
  const { isPc } = useSystem();
  const { t } = useTranslation();
  const dataId = historyItem.dataId;

  const durationSeconds = historyItem.durationSeconds || 0;
  const isShowCite = useContextSelector(ChatItemContext, (v) => v.isShowCite);
  const isShowFullText = useContextSelector(ChatItemContext, (v) => v.isShowFullText);
  const showWholeResponse = useContextSelector(ChatItemContext, (v) => v.showWholeResponse ?? true);
  const responseTags = useMemo(() => {
    return {
      ...addStatisticalDataToHistoryItem(historyItem),
      ...(!isShowCite
        ? {
            totalQuoteList: []
          }
        : {})
    };
  }, [historyItem, isShowCite]);
  const chatType = useContextSelector(ChatBoxContext, (v) => v.chatType);

  const notSharePage = useMemo(() => chatType !== 'share', [chatType]);

  const {
    isOpen: isOpenWholeModal,
    onOpen: onOpenWholeModal,
    onClose: onCloseWholeModal
  } = useDisclosure();

  const citationRenderList: CitationRenderItem[] = useMemo(() => {
    if (!isShowCite) return [];
    const quoteList: SearchDataResponseQuoteListItemType[] = responseTags.totalQuoteList ?? [];
    const toolCiteLinks: ToolCiteLinksType[] = responseTags.toolCiteLinks ?? [];

    // Dataset citations
    const datasetItems = Object.values(
      quoteList.reduce((acc: Record<string, SearchDataResponseQuoteListItemType[]>, cur) => {
        const collectionKey = normalizeEntityId(cur.collectionId);
        if (!acc[collectionKey]) {
          acc[collectionKey] = [cur];
        }
        return acc;
      }, {})
    )
      .flat()
      .map((item) => ({
        type: 'dataset' as const,
        key: item.collectionId,
        displayText: item.sourceName,
        icon:
          'imageId' in item && item.imageId
            ? 'core/dataset/imageFill'
            : getCollectionIcon({
                type: item.collectionType,
                sourceId: item.sourceId,
                name: item.sourceName
              }) || 'core/chat/quoteFill',
        ...(item.isExternalDataset
          ? isShowFullText && item.canReadExternalSource && item.remoteDocumentId
            ? {
                onClick: () => {
                  onOpenCiteModal({
                    collectionId: item.collectionId,
                    sourceId: item.sourceId,
                    sourceName: item.sourceName,
                    datasetId: item.datasetId,
                    quoteId: item.id,
                    isExternalDataset: true,
                    remoteDocumentId: item.remoteDocumentId,
                    canReadExternalSource: true,
                    canDownloadExternalSource: Boolean(
                      item.canDownloadExternalSource && item.remoteDocumentId
                    )
                  });
                }
              }
            : {
                disabled: true,
                tooltip: t('chat:external_dataset_no_full_text_tip')
              }
          : {
              onClick: () => {
                onOpenCiteModal({
                  collectionId: item.collectionId,
                  sourceId: item.sourceId,
                  sourceName: item.sourceName,
                  datasetId: item.datasetId
                });
              }
            })
      }));

    // Link citations
    const linkItems = toolCiteLinks.map((r, index) => ({
      type: 'link' as const,
      key: `${r.url}-${index}`,
      displayText: r.name,
      icon: 'common/link',
      onClick: () => {
        window.open(r.url, '_blank');
      }
    }));

    return [...datasetItems, ...linkItems];
  }, [responseTags, onOpenCiteModal, isShowCite, isShowFullText, t]);

  const notEmptyTags =
    (showFooterMeta && notSharePage) || (showFooterMeta && isPc && durationSeconds > 0);

  return !showTags ? null : (
    <>
      {/* quote */}
      {citationRenderList.length > 0 && (
        <CitationListCard items={citationRenderList} onOpenAll={() => onOpenCiteModal()} />
      )}

      {notEmptyTags && (
        <Flex alignItems={'center'} mt={3} flexWrap={'wrap'} gap={2}>
          {showFooterMeta && isPc && durationSeconds > 0 && (
            <MyTooltip label={t('chat:module_runtime_and')}>
              <MyTag colorSchema="purple" type="borderSolid" cursor={'default'}>
                {durationSeconds.toFixed(2)}s
              </MyTag>
            </MyTooltip>
          )}

          {showFooterMeta && notSharePage && showWholeResponse && (
            <MyTooltip label={t('chat:response.read_complete_response_tips')}>
              <MyTag
                colorSchema="gray"
                type="borderSolid"
                cursor={'pointer'}
                onClick={onOpenWholeModal}
              >
                {t('chat:response.read_complete_response')}
              </MyTag>
            </MyTooltip>
          )}
        </Flex>
      )}

      {isOpenWholeModal && <WholeResponseModal dataId={dataId} onClose={onCloseWholeModal} />}
    </>
  );
};

export default React.memo(ResponseTags);
