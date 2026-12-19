import React, { useMemo, useState } from 'react';
import { Box } from '@chakra-ui/react';
import type { MediaCitationGroup } from '@fastgpt/global/core/dataset/mediaCitation';
import type { MediaSegmentItem } from '@fastgpt/global/core/dataset/mediaTimeline';
import MediaSegmentPlayer from './MediaSegmentPlayer';
import type { MediaSourceAuth } from './MediaSegmentPlayer/useCollectionMediaUrl';

/**
 * 对话文中音视频引用播放卡片：仅将命中的引用片段虚拟拼接为连播时间轴（不展示整片时长与未命中空白），
 * 多片段时下方展示无缝拼接的分段条，点击任意片段即可跳播。
 */
const MediaCitationCard = React.memo(function MediaCitationCard({
  group,
  sourceAuth,
  canDownloadSource
}: {
  group: MediaCitationGroup;
  sourceAuth?: MediaSourceAuth;
  canDownloadSource: boolean;
}) {
  const [selectedSegmentId, setSelectedSegmentId] = useState<string>();
  const activeSegment = useMemo(
    () =>
      (selectedSegmentId && group.segments.find((seg) => seg.id === selectedSegmentId)) ||
      group.segments[0],
    [group.segments, selectedSegmentId]
  );

  const timelineSegments = useMemo<MediaSegmentItem[]>(
    () =>
      group.segments.map((seg) => ({
        id: seg.id,
        chunkIndex: seg.chunkIndex,
        startSeconds: seg.startSeconds,
        endSeconds: seg.endSeconds,
        startTime: seg.startTime,
        endTime: seg.endTime,
        title: seg.title
      })),
    [group.segments]
  );

  if (!activeSegment || !canDownloadSource) return null;

  return (
    <Box my={3} w={'100%'}>
      <MediaSegmentPlayer
        mediaType={group.mediaType}
        mode={'clips'}
        collectionId={group.collectionId}
        sourceName={group.sourceName}
        title={activeSegment.title}
        sourceAuth={sourceAuth}
        canDownloadSource={canDownloadSource}
        segments={timelineSegments}
        activeSegmentId={activeSegment.id}
        onSelectSegment={setSelectedSegmentId}
        onActiveSegmentChange={setSelectedSegmentId}
        lazyLoad
      />
    </Box>
  );
});

export default MediaCitationCard;
