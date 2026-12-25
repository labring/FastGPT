const activeMediaElements = new Set<HTMLMediaElement>();

/** 登记当前挂载或正在播放的媒体元素，供全局互斥暂停统一管理。 */
export const registerActiveMediaElement = (el: HTMLMediaElement) => {
  activeMediaElements.add(el);
};

/** 注销媒体元素，防止卸载后持有过期 DOM 引用。 */
export const unregisterActiveMediaElement = (el: HTMLMediaElement) => {
  activeMediaElements.delete(el);
};

/** 暂停当前页面内所有正在播放的媒体播放器（可排除当前即将播放的元素），防止外层与弹窗重叠出声。 */
export const pauseAllMediaPlayers = (except?: HTMLMediaElement | null) => {
  activeMediaElements.forEach((el) => {
    if (el !== except && !el.paused) {
      el.pause();
    }
  });
};

const GLOBAL_MEDIA_AUDIO_STORAGE_KEY = 'fastgpt:media-player-audio-state:v1';

type GlobalMediaAudioState = {
  volume: number;
  isMuted: boolean;
  lastNonZeroVolume: number;
};

const DEFAULT_GLOBAL_MEDIA_AUDIO_STATE: GlobalMediaAudioState = {
  volume: 1,
  isMuted: false,
  lastNonZeroVolume: 1
};

let globalMediaAudioState: GlobalMediaAudioState = { ...DEFAULT_GLOBAL_MEDIA_AUDIO_STATE };
let hasHydratedGlobalMediaAudioState = false;
const globalMediaAudioListeners = new Set<(state: GlobalMediaAudioState) => void>();

const normalizeGlobalMediaAudioState = (
  raw: Partial<GlobalMediaAudioState> | null | undefined
): GlobalMediaAudioState => {
  const rawVolume = typeof raw?.volume === 'number' && Number.isFinite(raw.volume) ? raw.volume : 1;
  const volume = Math.min(1, Math.max(0, rawVolume));
  const rawLastNonZero =
    typeof raw?.lastNonZeroVolume === 'number' && Number.isFinite(raw.lastNonZeroVolume)
      ? raw.lastNonZeroVolume
      : volume > 0.05
        ? volume
        : 1;
  const lastNonZeroVolume = Math.min(1, Math.max(0.05, rawLastNonZero));
  const isMuted = Boolean(raw?.isMuted) || volume <= 0.001;
  return { volume, isMuted, lastNonZeroVolume };
};

/**
 * 读取全系统共享的音视频音量与静音状态（首次客户端读取自动从 localStorage 恢复）。
 */
export const getGlobalMediaAudioState = (): GlobalMediaAudioState => {
  if (!hasHydratedGlobalMediaAudioState && typeof window !== 'undefined') {
    hasHydratedGlobalMediaAudioState = true;
    try {
      const saved = window.localStorage.getItem(GLOBAL_MEDIA_AUDIO_STORAGE_KEY);
      if (saved) {
        globalMediaAudioState = normalizeGlobalMediaAudioState(JSON.parse(saved));
      }
    } catch {
      // 隐私模式或存储受限时降级为内存态共享，不阻断播放。
    }
  }
  return globalMediaAudioState;
};

const emitGlobalMediaAudioState = (next: GlobalMediaAudioState, persist: boolean) => {
  globalMediaAudioState = next;
  hasHydratedGlobalMediaAudioState = true;
  if (persist && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(GLOBAL_MEDIA_AUDIO_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota/privacy errors
    }
  }
  globalMediaAudioListeners.forEach((listener) => listener(next));
};

/**
 * 更新全局音量并自动联动静音态（音量 > 0 自动取消静音，<= 0.001 自动进入静音）。
 */
export const setGlobalMediaVolume = (nextVolume: number): GlobalMediaAudioState => {
  const current = getGlobalMediaAudioState();
  const clamped = Math.min(
    1,
    Math.max(0, Number.isFinite(nextVolume) ? nextVolume : current.volume)
  );
  const muted = clamped <= 0.001;
  const next: GlobalMediaAudioState = {
    volume: clamped,
    isMuted: muted,
    lastNonZeroVolume: muted ? current.lastNonZeroVolume : Math.max(0.05, clamped)
  };
  emitGlobalMediaAudioState(next, true);
  return next;
};

/**
 * 全局切换静音 / 取消静音（取消静音时恢复上次非零音量）。
 */
export const toggleGlobalMediaMute = (): GlobalMediaAudioState => {
  const current = getGlobalMediaAudioState();
  if (current.isMuted || current.volume <= 0.001) {
    const restored = current.lastNonZeroVolume > 0.05 ? current.lastNonZeroVolume : 1;
    const next: GlobalMediaAudioState = {
      volume: restored,
      isMuted: false,
      lastNonZeroVolume: restored
    };
    emitGlobalMediaAudioState(next, true);
    return next;
  }
  const next: GlobalMediaAudioState = {
    volume: current.volume,
    isMuted: true,
    lastNonZeroVolume: Math.max(0.05, current.volume)
  };
  emitGlobalMediaAudioState(next, true);
  return next;
};

export const getServerGlobalMediaAudioState = (): GlobalMediaAudioState =>
  DEFAULT_GLOBAL_MEDIA_AUDIO_STATE;

export const subscribeGlobalMediaAudioState = (
  listener: (state: GlobalMediaAudioState) => void
) => {
  globalMediaAudioListeners.add(listener);
  let handleStorage: ((e: StorageEvent) => void) | undefined;
  if (typeof window !== 'undefined') {
    handleStorage = (e: StorageEvent) => {
      if (e.key !== GLOBAL_MEDIA_AUDIO_STORAGE_KEY || !e.newValue) return;
      try {
        emitGlobalMediaAudioState(normalizeGlobalMediaAudioState(JSON.parse(e.newValue)), false);
      } catch {
        // ignore malformed storage value
      }
    };
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    globalMediaAudioListeners.delete(listener);
    if (handleStorage && typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
    }
  };
};

export const resetGlobalMediaAudioState = () => {
  globalMediaAudioState = { ...DEFAULT_GLOBAL_MEDIA_AUDIO_STATE };
  hasHydratedGlobalMediaAudioState = false;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(GLOBAL_MEDIA_AUDIO_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
};
