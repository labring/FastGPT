import React, { useContext, useMemo } from 'react';
import { Box, HStack, Spinner } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MediaCitationCard from '@/components/core/dataset/MediaCitationCard';
import {
  normalizeMediaCiteIds,
  resolveMediaCitationGroups
} from '@fastgpt/global/core/dataset/mediaCitation';
import { MarkdownRendererRuntimeContext } from '../utils/runtimeContext';

/**
 * 渲染模型在正文中按需插入的 `<video data-cite-ids="...">` / `<audio data-cite-ids="...">` 引用标签：
 * 1. 仅信任当前消息权威引用列表（mediaQuoteMap），忽略模型编造或非音视频 ID；
 * 2. 同文件多片段自动融合为一张播放卡片并在下方展示片段切换条；
 * 3. 流式阶段按标签媒体类型展示轻量占位，受限分享链接（canDownloadMediaSource === false）静默隐藏。
 */
const MediaCiteBlock = ({
  citeIds,
  mediaType
}: {
  citeIds: string;
  mediaType?: 'audio' | 'video';
}) => {
  const { t } = useTranslation();
  const { showAnimation, chatAuthData, mediaQuoteMap, canDownloadMediaSource } = useContext(
    MarkdownRendererRuntimeContext
  );

  const ids = useMemo(() => normalizeMediaCiteIds(citeIds), [citeIds]);
  const groups = useMemo(
    () => resolveMediaCitationGroups(ids, mediaQuoteMap),
    [ids, mediaQuoteMap]
  );

  // 未开启原文件下载权限或无会话鉴权上下文时直接隐藏，保持纯文本降级体验。
  if (!canDownloadMediaSource || !chatAuthData) {
    return null;
  }

  // 流式生成期间 responseData 尚未落齐，先展示与目标媒体形态一致的轻量占位，避免布局跳动或提前闪空。
  if (showAnimation) {
    const hasAudio = groups.some((group) => group.mediaType === 'audio');
    const hasVideo = groups.some((group) => group.mediaType === 'video');
    const resolvedType =
      hasAudio && !hasVideo ? 'audio' : hasVideo && !hasAudio ? 'video' : mediaType;
    const isAudioSkeleton = resolvedType === 'audio';
    const preparingText =
      resolvedType === 'audio'
        ? t('common:audio_preparing')
        : resolvedType === 'video'
          ? t('common:video_preparing')
          : t('common:Loading');

    return (
      <Box
        my={isAudioSkeleton ? 2.5 : 3}
        w={'100%'}
        maxW={isAudioSkeleton ? '480px' : undefined}
        h={isAudioSkeleton ? '42px' : '120px'}
        bg={'myGray.100'}
        borderRadius={isAudioSkeleton ? 'full' : '8px'}
        display={'flex'}
        alignItems={'center'}
        justifyContent={'center'}
      >
        <HStack spacing={2} color={'myGray.500'}>
          <Spinner size={'xs'} color={'primary.500'} />
          <Box as={'span'} fontSize={'xs'}>
            {preparingText}
          </Box>
        </HStack>
      </Box>
    );
  }

  if (groups.length === 0) {
    return null;
  }

  return (
    <Box w={'100%'}>
      {groups.map((group) => (
        <MediaCitationCard
          key={group.collectionId}
          group={group}
          sourceAuth={chatAuthData}
          canDownloadSource={canDownloadMediaSource}
        />
      ))}
    </Box>
  );
};

export default React.memo(MediaCiteBlock);
