import { useEffect, useMemo, useState } from 'react';
import type { ReadCollectionSourceBodyType } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getCollectionSource } from '@/web/core/dataset/api/collection';

type CachedUrlEntry = {
  url: string;
  expiresAt: number;
};

const MEDIA_URL_CACHE_TTL_MS = 20 * 60 * 1000;
const MAX_MEDIA_URL_CACHE_SIZE = 100;
const mediaUrlCache = new Map<string, CachedUrlEntry>();
const inFlightMediaUrlRequests = new Map<string, Promise<string>>();

export type MediaSourceAuth = Omit<
  ReadCollectionSourceBodyType,
  'collectionId' | 'customUid' | 'authProxy'
>;

export const buildMediaUrlCacheKey = (collectionId: string, sourceAuth?: MediaSourceAuth) => {
  const outLink =
    sourceAuth && 'outLinkAuthData' in sourceAuth ? sourceAuth.outLinkAuthData : undefined;
  return JSON.stringify([
    collectionId,
    sourceAuth && 'appId' in sourceAuth ? (sourceAuth.appId ?? '') : '',
    sourceAuth && 'skillId' in sourceAuth ? (sourceAuth.skillId ?? '') : '',
    sourceAuth && 'sourceType' in sourceAuth ? (sourceAuth.sourceType ?? '') : '',
    sourceAuth && 'sourceId' in sourceAuth ? (sourceAuth.sourceId ?? '') : '',
    sourceAuth?.chatId ?? '',
    sourceAuth?.chatItemDataId ?? '',
    outLink?.shareId ?? '',
    outLink?.outLinkUid ?? ''
  ]);
};

const setMediaUrlCacheEntry = (key: string, entry: CachedUrlEntry) => {
  if (mediaUrlCache.has(key)) {
    mediaUrlCache.delete(key);
  } else if (mediaUrlCache.size >= MAX_MEDIA_URL_CACHE_SIZE) {
    const oldestKey = mediaUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      mediaUrlCache.delete(oldestKey);
    }
  }
  mediaUrlCache.set(key, entry);
};

export const invalidateMediaUrlCache = (cacheKey?: string) => {
  if (cacheKey) {
    mediaUrlCache.delete(cacheKey);
    inFlightMediaUrlRequests.delete(cacheKey);
  } else {
    mediaUrlCache.clear();
    inFlightMediaUrlRequests.clear();
  }
};

const toReadCollectionSourceBody = (
  collectionId: string,
  sourceAuth?: MediaSourceAuth
): ReadCollectionSourceBodyType =>
  ({
    ...(sourceAuth ?? {}),
    collectionId
  }) as ReadCollectionSourceBodyType;

export const fetchCollectionMediaUrlDeduped = (
  collectionId: string,
  sourceAuth?: MediaSourceAuth
): Promise<string> => {
  const cacheKey = buildMediaUrlCacheKey(collectionId, sourceAuth);
  const cached = mediaUrlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.url);
  }

  const existing = inFlightMediaUrlRequests.get(cacheKey);
  if (existing) {
    return existing;
  }

  const request = getCollectionSource(toReadCollectionSourceBody(collectionId, sourceAuth))
    .then((res) => {
      const url = res?.value || '';
      if (url) {
        setMediaUrlCacheEntry(cacheKey, {
          url,
          expiresAt: Date.now() + MEDIA_URL_CACHE_TTL_MS
        });
      }
      return url;
    })
    .finally(() => {
      inFlightMediaUrlRequests.delete(cacheKey);
    });

  inFlightMediaUrlRequests.set(cacheKey, request);
  return request;
};

type MediaUrlErrorKind = 'notFound' | 'unauthorized' | 'loadFailed';

const MEDIA_NOT_FOUND_STATUS_TEXTS = new Set<string>([
  DatasetErrEnum.unExistCollection,
  DatasetErrEnum.unExist,
  CommonErrEnum.fileNotFound
]);
const MEDIA_UNAUTHORIZED_STATUS_TEXTS = new Set<string>([
  DatasetErrEnum.unAuthDatasetFile,
  DatasetErrEnum.unAuthDatasetCollection,
  DatasetErrEnum.unAuthDataset,
  ChatErrEnum.unAuthChat,
  CommonErrEnum.unAuthFile
]);

/** 根据接口拒绝载荷区分资源已删除、无权限与网络加载失败，避免将 404/403 误提示为格式不支持。 */
export const resolveMediaUrlErrorKind = (error: unknown): MediaUrlErrorKind => {
  if (typeof error === 'object' && error !== null) {
    const statusText = 'statusText' in error ? error.statusText : undefined;
    const code = 'code' in error ? error.code : undefined;
    if (typeof statusText === 'string') {
      if (MEDIA_NOT_FOUND_STATUS_TEXTS.has(statusText)) return 'notFound';
      if (MEDIA_UNAUTHORIZED_STATUS_TEXTS.has(statusText)) return 'unauthorized';
    }
    if (code === 404) return 'notFound';
    if (code === 401 || code === 403) return 'unauthorized';
  }
  return 'loadFailed';
};

/** 懒加载并短时缓存集合媒体签名地址，支持同 key 并发去重与失败淘汰重试。 */
export const useCollectionMediaUrl = ({
  collectionId,
  sourceAuth,
  externalSrc,
  enabled = true,
  retryNonce = 0
}: {
  collectionId: string;
  sourceAuth?: MediaSourceAuth;
  externalSrc?: string;
  enabled?: boolean;
  retryNonce?: number;
}) => {
  const cacheKey = useMemo(
    () => buildMediaUrlCacheKey(collectionId, sourceAuth),
    [collectionId, sourceAuth]
  );
  const requestKey = `${cacheKey}#${retryNonce}`;
  const [fetched, setFetched] = useState<{
    key: string;
    src: string;
    errorKind: MediaUrlErrorKind | null;
  }>({ key: '', src: '', errorKind: null });

  const hasFetchedForKey = fetched.key === requestKey;

  useEffect(() => {
    if (externalSrc || !enabled || !collectionId) return;

    let cancelled = false;
    fetchCollectionMediaUrlDeduped(collectionId, sourceAuth)
      .then((url) => {
        if (cancelled) return;
        setFetched({ key: requestKey, src: url, errorKind: url ? null : 'notFound' });
      })
      .catch((error) => {
        if (!cancelled) {
          setFetched({ key: requestKey, src: '', errorKind: resolveMediaUrlErrorKind(error) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [collectionId, enabled, externalSrc, requestKey, sourceAuth]);

  const src = externalSrc || (hasFetchedForKey ? fetched.src : '');
  const errorKind = !externalSrc && enabled && hasFetchedForKey ? fetched.errorKind : null;
  const error = errorKind !== null;
  const loading = !externalSrc && enabled && Boolean(collectionId) && !hasFetchedForKey;

  return { src, loading, error, errorKind, cacheKey };
};
