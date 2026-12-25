import { useCallback, useState } from 'react';

/**
 * 管理单个集合（collectionId）作用域内的媒体播放/暂停触发计数与播放态。
 *
 * 将状态绑定到 collectionId，可在切换集合时自动归零触发计数与播放态，
 * 避免依赖 useEffect 同步重置导致额外渲染。
 */
export const useMediaCollectionPlayback = (collectionId: string) => {
  const [playTriggerState, setPlayTriggerState] = useState<{
    collectionId: string;
    count: number;
  }>({ collectionId, count: 0 });
  const mediaPlayTrigger =
    playTriggerState.collectionId === collectionId ? playTriggerState.count : 0;
  const triggerMediaPlay = useCallback(() => {
    setPlayTriggerState((prev) => ({
      collectionId,
      count: prev.collectionId === collectionId ? prev.count + 1 : 1
    }));
  }, [collectionId]);

  const [pauseTriggerState, setPauseTriggerState] = useState<{
    collectionId: string;
    count: number;
  }>({ collectionId, count: 0 });
  const mediaPauseTrigger =
    pauseTriggerState.collectionId === collectionId ? pauseTriggerState.count : 0;
  const triggerMediaPause = useCallback(() => {
    setPauseTriggerState((prev) => ({
      collectionId,
      count: prev.collectionId === collectionId ? prev.count + 1 : 1
    }));
  }, [collectionId]);

  const [playingState, setPlayingState] = useState<{
    collectionId: string;
    playing: boolean;
  }>({ collectionId, playing: false });
  const isMediaPlaying = playingState.collectionId === collectionId ? playingState.playing : false;
  const setIsMediaPlaying = useCallback(
    (playing: boolean) => {
      setPlayingState({ collectionId, playing });
    },
    [collectionId]
  );

  return {
    mediaPlayTrigger,
    triggerMediaPlay,
    mediaPauseTrigger,
    triggerMediaPause,
    isMediaPlaying,
    setIsMediaPlaying
  };
};
