import React, { useContext, useMemo } from 'react';
import { Box, HStack, Spinner } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MediaCitationCard from '@/components/core/dataset/MediaCitationCard';
import {
  parseMediaCiteBlockIds,
  resolveMediaCitationGroups
} from '@fastgpt/global/core/dataset/mediaCitation';
import { MarkdownRendererRuntimeContext } from '../utils/runtimeContext';

/**
 * 渲染模型在正文中按需插入的 ```media-cite 代码块：
 * 1. 仅信任当前消息权威引用列表（mediaQuoteMap），忽略模型编造或非音视频 ID；
 * 2. 同文件多片段自动融合为一张播放卡片并在下方展示片段切换条；
 * 3. 流式阶段轻量占位，受限分享链接（canDownloadMediaSource === false）静默隐藏。
 */
const MediaCiteBlock = ({ code }: { code: string }) => {
  const { t } = useTranslation();
  const { showAnimation, chatAuthData, mediaQuoteMap, canDownloadMediaSource } = useContext(
    MarkdownRendererRuntimeContext
  );

  const ids = useMemo(() => parseMediaCiteBlockIds(code), [code]);
  const groups = useMemo(
    () => resolveMediaCitationGroups(ids, mediaQuoteMap),
    [ids, mediaQuoteMap]
  );

  // 未开启原文件下载权限或无会话鉴权上下文时直接隐藏，保持纯文本降级体验。
  if (!canDownloadMediaSource || !chatAuthData) {
    return null;
  }

  // 流式生成期间 responseData 尚未落齐，先展示轻量占位避免泄露原始 ID 或提前闪空；
  // 尚无法区分音/视频类型或同时包含音视频时显示通用“加载中...”，避免音频误提示“视频就绪中...”。
  if (showAnimation) {
    const hasAudio = groups.some((group) => group.mediaType === 'audio');
    const hasVideo = groups.some((group) => group.mediaType === 'video');
    const preparingText =
      hasAudio && !hasVideo
        ? t('common:audio_preparing')
        : hasVideo && !hasAudio
          ? t('common:video_preparing')
          : t('common:Loading');

    return (
      <Box
        my={3}
        w={'100%'}
        h={'120px'}
        bg={'myGray.100'}
        borderRadius={'8px'}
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
