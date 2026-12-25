import React from 'react';
import { Box, Button, Flex, HStack, Link } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

export type MediaDecodeErrorKind = 'unsupported' | 'network' | 'sourceFailed';

/**
 * 判断视频元素是否处于「音轨可解、视频轨无法解码」状态（例如 Chromium 播放 Apple ProRes .mov 时
 * 不触发 onError，但在 readyState >= HAVE_CURRENT_DATA(2) 后视频宽高仍为 0x0）。
 */
export const isVideoTrackUnplayable = (
  mediaType: 'audio' | 'video',
  el: Pick<HTMLVideoElement, 'readyState' | 'videoWidth' | 'videoHeight'> | null
): boolean =>
  mediaType === 'video' &&
  Boolean(el) &&
  el!.readyState >= 2 &&
  (el!.videoWidth === 0 || el!.videoHeight === 0);

/**
 * 将 HTMLMediaElement.error.code 归类为语义化的恢复策略：
 * - `MEDIA_ERR_NETWORK (2)`：确定网络中断；
 * - `MEDIA_ERR_DECODE (3)`：已拉取字节流但编码解码失败（明确不支持/损坏）；
 * - `MEDIA_ERR_SRC_NOT_SUPPORTED (4)`：Chromium 在首次拉取 MP4 被网络中断或遇到不支持容器时均会抛出 code=4，
 *   归类为 `sourceFailed`，同时提供「重试」与「打开原文件」入口，保证网络恢复后可在播放器内免刷新续播。
 */
export const classifyMediaElementError = (mediaErrCode?: number): MediaDecodeErrorKind => {
  if (mediaErrCode === 2) return 'network';
  if (mediaErrCode === 3) return 'unsupported';
  return 'sourceFailed';
};

/** 计算播放器降级提示条的操作按钮状态：终态权鉴/缺失不重试，明确不支持编解码主推打开原文件，网络或首帧源失败均提供重试。 */
export const resolveMediaFallbackActions = ({
  urlError,
  urlErrorKind,
  decodeErrorKind,
  src
}: {
  urlError: boolean;
  urlErrorKind: 'notFound' | 'unauthorized' | 'loadFailed' | null;
  decodeErrorKind: MediaDecodeErrorKind;
  src: string;
}) => {
  const isTerminalSourceError = urlErrorKind === 'notFound' || urlErrorKind === 'unauthorized';
  const canOpenSourceFile = Boolean(src) && !urlError && !isTerminalSourceError;
  const canRetryLoad =
    !isTerminalSourceError &&
    (urlError || decodeErrorKind === 'network' || decodeErrorKind === 'sourceFailed');
  return {
    isTerminalSourceError,
    canOpenSourceFile,
    canRetryLoad
  };
};

export const MediaPlaybackFallbackBar = ({
  mediaType,
  fallbackMessage,
  canOpenSourceFile,
  canRetryLoad,
  src,
  openSourceLabel,
  retryLabel,
  onRetryLoad
}: {
  mediaType: 'audio' | 'video';
  fallbackMessage: string;
  canOpenSourceFile: boolean;
  canRetryLoad: boolean;
  src: string;
  openSourceLabel: string;
  retryLabel: string;
  onRetryLoad: () => void;
}) => (
  <Flex
    alignItems={'center'}
    justifyContent={'space-between'}
    px={3}
    py={2.5}
    bg={'myGray.50'}
    borderRadius={'md'}
    border={'1px solid'}
    borderColor={'borderColor.low'}
    gap={3}
  >
    <HStack spacing={2} minW={0} flex={1}>
      <MyIcon
        name={mediaType === 'audio' ? 'file/fill/audio' : 'file/fill/video'}
        w={'18px'}
        flexShrink={0}
      />
      <MyTooltip label={fallbackMessage} showOnlyWhenOverflow shouldWrapChildren={false}>
        <Box as={'span'} flex={1} fontSize={'xs'} color={'myGray.600'} noOfLines={1} minW={0}>
          {fallbackMessage}
        </Box>
      </MyTooltip>
    </HStack>
    {(canOpenSourceFile || canRetryLoad) && (
      <HStack spacing={3} flexShrink={0}>
        {canOpenSourceFile && (
          <Link
            href={src}
            isExternal
            rel={'noopener noreferrer'}
            fontSize={'xs'}
            fontWeight={'500'}
            color={'primary.600'}
            onClick={(e) => {
              e.stopPropagation();
            }}
          >
            {openSourceLabel}
          </Link>
        )}
        {canRetryLoad && (
          <Button
            type={'button'}
            variant={'link'}
            size={'xs'}
            minW={'auto'}
            h={'auto'}
            fontWeight={'500'}
            fontSize={'xs'}
            color={'myGray.700'}
            _hover={{ color: 'primary.600', textDecoration: 'underline' }}
            _focusVisible={{
              outline: '2px solid',
              outlineColor: 'primary.500',
              outlineOffset: '2px'
            }}
            onClick={(e) => {
              e.stopPropagation();
              onRetryLoad();
            }}
          >
            {retryLabel}
          </Button>
        )}
      </HStack>
    )}
  </Flex>
);
