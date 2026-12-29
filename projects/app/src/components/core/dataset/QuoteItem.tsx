import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { getChatAuthTargetInput } from '@/web/core/chat/utils';
import React, { useMemo, useState } from 'react';
import { Box, Flex, Link, Progress } from '@chakra-ui/react';
import RawSourceBox from '@/components/core/dataset/RawSourceBox';
import type {
  SearchDataResponseQuoteItemType,
  SearchDataResponseQuoteScoreType
} from '@fastgpt/global/core/dataset/type';
import NextLink from 'next/link';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import dynamic from 'next/dynamic';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { SearchScoreTypeEnum, SearchScoreTypeMap } from '@fastgpt/global/core/dataset/constants';
import {
  parseDatasetDataMediaMeta,
  resolveQuoteMediaType
} from '@fastgpt/global/core/dataset/utils';
import type { ReadCollectionSourceBodyType } from '@fastgpt/global/openapi/core/dataset/collection/api';
import Markdown from '@/components/Markdown';

const InputDataModal = dynamic(
  () => import('@/pageComponents/dataset/detail/components/InputDataModal')
);
const MediaSegmentPlayer = dynamic(() => import('@/components/core/dataset/MediaSegmentPlayer'), {
  ssr: false
});

export type ScoreItemType = {
  type: SearchScoreTypeEnum;
  value: number;
  index: number;
};
export const scoreTheme: Record<
  string,
  {
    color: string;
    bg: string;
    borderColor: string;
    colorScheme: string;
  }
> = {
  '0': {
    color: '#6F5DD7',
    bg: '#F0EEFF',
    borderColor: '#D3CAFF',
    colorScheme: 'purple'
  },
  '1': {
    color: '#9E53C1',
    bg: '#FAF1FF',
    borderColor: '#ECF',
    colorScheme: 'pink'
  },
  '2': {
    color: '#0884DD',
    bg: '#F0FBFF',
    borderColor: '#BCE7FF',
    colorScheme: 'blue'
  }
};

export const formatScore = (score?: SearchDataResponseQuoteScoreType) => {
  if (!Array.isArray(score)) {
    return {
      primaryScore: undefined,
      secondaryScore: []
    };
  }

  const scoreList = [
    SearchScoreTypeEnum.rrf,
    SearchScoreTypeEnum.reRank,
    SearchScoreTypeEnum.embedding,
    SearchScoreTypeEnum.fullText
  ]
    .map((type) => score.find((item): item is ScoreItemType => item.type === type))
    .filter((item): item is ScoreItemType => !!item);

  const primaryScore = scoreList[0];
  const secondaryScore = primaryScore
    ? scoreList.slice(1).filter((item) => item.type !== primaryScore.type)
    : [];

  return {
    primaryScore,
    secondaryScore
  };
};

const QuoteItem = ({
  quoteItem,
  canDownloadSource,
  canEditData,
  canEditDataset,
  externalDatasetLabel,
  appId,
  skillId,
  sourceType,
  chatId,
  chatItemDataId,
  outLinkAuthData
}: {
  quoteItem: Omit<SearchDataResponseQuoteItemType, 'metadata'> & {
    q: string;
    a?: string;
    imagePreivewUrl?: string;
    metadata?: Record<string, any>;
  };
  canDownloadSource?: boolean;
  canEditData?: boolean;
  canEditDataset?: boolean;
  externalDatasetLabel?: string;
} & Omit<ReadCollectionSourceBodyType, 'collectionId' | 'customUid' | 'authProxy'>) => {
  const { t, i18n } = useSafeTranslation();
  const [editInputData, setEditInputData] = useState<{ dataId: string; collectionId: string }>();

  const externalUrl = canDownloadSource && quoteItem.externalSource?.sourceUrl;
  const resolvedExternalLabel = quoteItem.externalSource
    ? externalDatasetLabel ||
      (quoteItem.externalSource.pluginName
        ? parseI18nString(quoteItem.externalSource.pluginName, i18n?.language || 'zh-CN')
        : undefined) ||
      t('dataset:external_dataset')
    : undefined;

  const score = useMemo(() => {
    return formatScore(quoteItem.score);
  }, [quoteItem.score]);

  const mediaMeta = useMemo(
    () => parseDatasetDataMediaMeta(quoteItem.metadata),
    [quoteItem.metadata]
  );
  const mediaType = useMemo(
    () =>
      resolveQuoteMediaType({
        collectionType: quoteItem.collectionType,
        sourceId: quoteItem.sourceId,
        sourceName: quoteItem.sourceName,
        hasMediaMeta: Boolean(mediaMeta)
      }),
    [mediaMeta, quoteItem.collectionType, quoteItem.sourceId, quoteItem.sourceName]
  );

  const mediaTitle = mediaMeta?.title;
  const mediaContent = quoteItem.q;

  const mediaSourceAuth = useMemo(
    () => ({
      ...getChatAuthTargetInput({ appId, skillId, sourceType, outLinkAuthData }),
      chatId,
      chatItemDataId
    }),
    [appId, chatId, chatItemDataId, outLinkAuthData, skillId, sourceType]
  );

  return (
    <>
      <MyBox
        position={'relative'}
        overflow={mediaType ? 'visible' : 'hidden'}
        fontSize={'sm'}
        whiteSpace={'pre-wrap'}
        wordBreak={'break-all'}
        _hover={{ '& .hover-data': { visibility: 'visible' } }}
        h={'100%'}
        display={'flex'}
        flexDirection={'column'}
      >
        {(score?.primaryScore || score.secondaryScore.length > 0) && (
          <Flex alignItems={'center'} mb={3} flexWrap={'wrap'} gap={3}>
            {score?.primaryScore && (
              <MyTooltip
                label={
                  resolvedExternalLabel && score.primaryScore.type !== SearchScoreTypeEnum.reRank
                    ? resolvedExternalLabel
                    : t(SearchScoreTypeMap[score.primaryScore.type]?.desc)
                }
              >
                <Flex
                  px={'12px'}
                  py={'5px'}
                  borderRadius={'md'}
                  color={'primary.700'}
                  bg={'primary.50'}
                  borderWidth={'1px'}
                  borderColor={'primary.200'}
                  alignItems={'center'}
                  fontSize={'sm'}
                >
                  <Box>#{score.primaryScore.index + 1}</Box>
                  <Box
                    borderRightColor={'primary.700'}
                    borderRightWidth={'1px'}
                    h={'14px'}
                    mx={2}
                  />
                  <Box>
                    {resolvedExternalLabel && score.primaryScore.type !== SearchScoreTypeEnum.reRank
                      ? resolvedExternalLabel
                      : t(SearchScoreTypeMap[score.primaryScore.type]?.label)}
                    {quoteItem.externalSource ||
                    SearchScoreTypeMap[score.primaryScore.type]?.showScore
                      ? ` ${score.primaryScore.value?.toFixed(4)}`
                      : ''}
                  </Box>
                </Flex>
              </MyTooltip>
            )}
            {score.secondaryScore.map((item, i) => {
              const theme = scoreTheme[i];
              const isExternalSecondary =
                Boolean(resolvedExternalLabel) && item.type !== SearchScoreTypeEnum.reRank;

              return (
                <MyTooltip
                  key={item.type}
                  label={
                    isExternalSecondary
                      ? resolvedExternalLabel
                      : t(SearchScoreTypeMap[item.type]?.desc)
                  }
                >
                  <Box fontSize={'xs'}>
                    <Flex alignItems={'flex-start'} lineHeight={1.2} mb={1}>
                      <Box
                        px={'5px'}
                        borderWidth={'1px'}
                        borderRadius={'sm'}
                        mr={'2px'}
                        {...(theme && {
                          color: theme.color,
                          bg: theme.bg,
                          borderColor: theme.borderColor
                        })}
                      >
                        <Box transform={'scale(0.9)'}>#{item.index + 1}</Box>
                      </Box>
                      <Box transform={'scale(0.9)'}>
                        {isExternalSecondary
                          ? resolvedExternalLabel
                          : t(SearchScoreTypeMap[item.type]?.label)}
                        : {item.value.toFixed(4)}
                      </Box>
                    </Flex>
                    <Box h={'4px'}>
                      {SearchScoreTypeMap[item.type]?.showScore && (
                        <Progress
                          value={item.value * 100}
                          h={'4px'}
                          w={'100%'}
                          size="sm"
                          borderRadius={'20px'}
                          {...(theme && {
                            colorScheme: theme.colorScheme
                          })}
                          bg="#E8EBF0"
                        />
                      )}
                    </Box>
                  </Box>
                </MyTooltip>
              );
            })}
          </Flex>
        )}

        <Box flex={'1 0 0'}>
          {mediaType && mediaMeta && (
            <Box mb={3}>
              <MediaSegmentPlayer
                mediaType={mediaType}
                mode={'slice'}
                collectionId={quoteItem.collectionId}
                sourceAuth={mediaSourceAuth}
                canDownloadSource={canDownloadSource !== false}
                startSeconds={mediaMeta.startSeconds}
                endSeconds={mediaMeta.endSeconds}
                title={mediaMeta.title}
                hideHeader
                lazyLoad
              />
            </Box>
          )}
          {mediaType && mediaMeta ? (
            <>
              {mediaTitle && (
                <Box
                  fontSize={'14px'}
                  fontWeight={'600'}
                  lineHeight={'20px'}
                  color={'#111824'}
                  mb={'4px'}
                >
                  {mediaTitle}
                </Box>
              )}
              <Markdown source={mediaContent} />
            </>
          ) : (
            <Markdown source={quoteItem.q} />
          )}
          <Markdown source={quoteItem.a} />
        </Box>

        <Flex
          alignItems={'center'}
          flexWrap={'wrap'}
          mt={3}
          gap={4}
          color={'myGray.500'}
          fontSize={'xs'}
        >
          <MyTooltip label={t('common:core.dataset.Quote Length')}>
            <Flex alignItems={'center'}>
              <MyIcon name="common/text/t" w={'14px'} mr={1} color={'myGray.500'} />
              {quoteItem.q.length + (quoteItem.a?.length || 0)}
            </Flex>
          </MyTooltip>
          {externalUrl && isValidHttpUrl(externalUrl) ? (
            <Link
              href={externalUrl.trim()}
              isExternal
              rel="noopener noreferrer"
              fontWeight="bold"
              color="primary.600"
            >
              {quoteItem.sourceName}
            </Link>
          ) : (
            <RawSourceBox
              fontWeight={'bold'}
              color={'black'}
              collectionType={quoteItem.collectionType}
              collectionId={quoteItem.collectionId}
              rawSourceName={quoteItem.sourceName}
              rawSourceId={quoteItem.sourceId}
              canView={!quoteItem.externalSource && canDownloadSource}
              chatId={chatId}
              chatItemDataId={chatItemDataId}
              {...getChatAuthTargetInput({ appId, skillId, sourceType, outLinkAuthData })}
            />
          )}
          <Box flex={1} />
          {quoteItem.id && canEditData && (
            <MyTooltip label={t('common:core.dataset.data.Edit')}>
              <Box
                className="hover-data"
                visibility={'hidden'}
                display={'flex'}
                alignItems={'center'}
                justifyContent={'center'}
              >
                <MyIcon
                  name={'edit'}
                  w={['16px', '18px']}
                  h={['16px', '18px']}
                  cursor={'pointer'}
                  color={'myGray.600'}
                  _hover={{
                    color: 'primary.600'
                  }}
                  onClick={() =>
                    setEditInputData({
                      dataId: quoteItem.id,
                      collectionId: quoteItem.collectionId
                    })
                  }
                />
              </Box>
            </MyTooltip>
          )}
          {canEditDataset && (
            <Link
              as={NextLink}
              className="hover-data"
              display={'flex'}
              alignItems={'center'}
              visibility={'hidden'}
              color={'primary.500'}
              href={`/dataset/detail?datasetId=${quoteItem.datasetId}&currentTab=dataCard&collectionId=${quoteItem.collectionId}`}
            >
              {t('common:to_dataset')}
              <MyIcon name={'common/rightArrowLight'} w={'10px'} />
            </Link>
          )}
        </Flex>
      </MyBox>

      {editInputData && (
        <InputDataModal
          onClose={() => setEditInputData(undefined)}
          onSuccess={() => {
            console.log('更新引用成功');
          }}
          dataId={editInputData.dataId}
          collectionId={editInputData.collectionId}
        />
      )}
    </>
  );
};

export default React.memo(QuoteItem);
