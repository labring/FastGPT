import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { getDomainDefaultConfig } from '@fastgpt/global/common/system/config/schema';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import Head from 'next/head';
import React, { useEffect, useMemo } from 'react';

type NextHeadProps = {
  /** 分享页、文档等已有完整标题的页面直接使用该值。 */
  title?: string;
  /** 站内资源页传入当前资源名，加载期间只显示系统名。 */
  resourceName?: string;
  /** 仅用于独立外链分享等需要覆盖站点 Favicon 的页面；未传或非有效图片地址时统一回退站点默认 Favicon。 */
  icon?: string;
  desc?: string;
  robots?: string;
};

const WHITESPACE_REGEX = /\s/;
const DEFAULT_FAVICON_PATH = '/favicon.ico';
const FALLBACK_FAVICON_ATTR = 'data-fastgpt-favicon';

const normalizeFaviconCandidate = (value?: string): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === '/') return undefined;
  if (!WHITESPACE_REGEX.test(trimmed) && isValidHttpUrl(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return getWebReqUrl(trimmed);
  }
  return undefined;
};

const resolveFaviconHref = ({
  icon,
  siteFavicon
}: {
  icon?: string;
  siteFavicon?: string;
}): string =>
  normalizeFaviconCandidate(icon) ??
  normalizeFaviconCandidate(siteFavicon) ??
  normalizeFaviconCandidate(getDomainDefaultConfig('site').favicon) ??
  getWebReqUrl(DEFAULT_FAVICON_PATH);

const syncDocumentFavicon = (href: string) => {
  if (typeof document === 'undefined' || !document.head) return;

  // rel~='icon' 仅匹配 icon / shortcut icon，避免误改 apple-touch-icon 等移动端图标。
  const iconLinks = Array.from(
    document.head.querySelectorAll<HTMLLinkElement>("link[rel~='icon']")
  );
  const hasManagedLink = iconLinks.some(
    (link) => link.getAttribute(FALLBACK_FAVICON_ATTR) !== 'true'
  );

  if (hasManagedLink) {
    for (const link of iconLinks) {
      if (link.getAttribute(FALLBACK_FAVICON_ATTR) === 'true') {
        link.remove();
      } else if (link.getAttribute('href') !== href) {
        link.setAttribute('href', href);
      }
    }
    return;
  }

  let fallbackLink = iconLinks[0];
  if (!fallbackLink) {
    fallbackLink = document.createElement('link');
    fallbackLink.rel = 'icon';
    fallbackLink.setAttribute(FALLBACK_FAVICON_ATTR, 'true');
    document.head.appendChild(fallbackLink);
  }

  if (fallbackLink.getAttribute('href') !== href) {
    fallbackLink.setAttribute('href', href);
  }
};

/** 渲染页面文档头部元信息；统一按「显式有效 icon → 站点 Favicon → /favicon.ico」收敛标签页图标。 */
const NextHead = ({ title, resourceName, icon, desc, robots }: NextHeadProps) => {
  const systemTitle =
    useSystemStore((state) => state.feConfigs?.systemTitle)?.trim() ||
    getDomainDefaultConfig('site').name;
  const name = resourceName?.trim();
  const pageTitle = title || (name ? `${systemTitle} | ${name}` : systemTitle);
  const siteFavicon = useSystemStore((state) => state.feConfigs?.favicon);

  const formatIcon = useMemo(() => resolveFaviconHref({ icon, siteFavicon }), [icon, siteFavicon]);

  // 针对 Chromium / WebKit 浏览器对 React Head 动态更新 favicon 的非响应问题，
  // 直接同步真实 DOM 的 icon link 并清理冗余兜底节点，确保路由切换后图标即时刷新且不残留。
  useEffect(() => {
    syncDocumentFavicon(formatIcon);
  }, [formatIcon]);

  return (
    <Head>
      <title>{pageTitle}</title>
      <meta
        name="viewport"
        content="width=device-width,initial-scale=1.0,maximum-scale=1.0,minimum-scale=1.0,user-scalable=no, viewport-fit=cover"
      />
      <meta httpEquiv="Content-Security-Policy" content="img-src * data: blob:;" />
      {desc && <meta name="description" content={desc} />}
      {robots && <meta name="robots" content={robots} />}
      <link key="favicon" rel="icon" href={formatIcon} />
    </Head>
  );
};

export default NextHead;
