export const TOP_BANNER_DISMISS_STORAGE_KEY = 'fg_top_banner_dismissed';
export const TOP_BANNER_CAMPAIGN_ID = 'sealos_desktop_launch';
export const TOP_BANNER_DISMISS_COOKIE_MAX_AGE = 31536000;
export const TOP_BANNER_SHARED_COOKIE_DOMAIN = 'fastgpt.cn';
export const TOP_BANNER_DISMISSED_ATTR = 'data-top-banner-dismissed';

const dismissedCampaignIds = new Set<string>();
const listeners = new Set<() => void>();

/**
 * Resolve the shared cookie domain for `.fastgpt.cn` hosts while keeping
 * localhost, IP addresses, and preview domains host-only.
 */
export function resolveTopBannerCookieDomain(hostname: string): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (
    normalized === TOP_BANNER_SHARED_COOKIE_DOMAIN ||
    normalized.endsWith(`.${TOP_BANNER_SHARED_COOKIE_DOMAIN}`)
  ) {
    return `.${TOP_BANNER_SHARED_COOKIE_DOMAIN}`;
  }
  return null;
}

type CookieDocument = { cookie?: string };
type StorageHost = { localStorage?: { getItem(key: string): string | null } };

/**
 * Self-contained synchronous reader for persisted top banner dismissal state
 * (shared `.fastgpt.cn` cookie with same-origin `localStorage` fallback).
 *
 * Receives `doc` and `host` as parameters instead of referencing global
 * `typeof window` (which Next.js server builds constant-fold to `"undefined"`),
 * so both the client runtime and `topBannerBootstrapScript` execute the exact
 * same function body.
 */
function readPersistedTopBannerDismissed(
  doc: CookieDocument | undefined,
  host: StorageHost | undefined,
  storageKey: string,
  campaignId: string
): boolean {
  if (doc) {
    try {
      const rawCookie = doc.cookie;
      if (rawCookie) {
        const parts = rawCookie.split(';');
        for (let i = 0; i < parts.length; i++) {
          const trimmed = parts[i].trim();
          const separatorIndex = trimmed.indexOf('=');
          if (separatorIndex === -1) continue;
          if (trimmed.slice(0, separatorIndex) !== storageKey) continue;
          const rawValue = trimmed.slice(separatorIndex + 1);
          let decoded = rawValue;
          try {
            decoded = decodeURIComponent(rawValue);
          } catch (_e) {
            // Fall back to the raw value if the cookie value contains malformed percent-encoding.
          }
          if (decoded === campaignId) return true;
        }
      }
    } catch (_e) {
      // Blocked cookie access falls back to localStorage and in-memory state.
    }
  }

  if (host) {
    try {
      const storage = host.localStorage;
      if (storage && storage.getItem(storageKey) === campaignId) {
        return true;
      }
    } catch (_e) {
      // Blocked localStorage falls back to cookies and in-memory state.
    }
  }

  return false;
}

/** Check whether the active top banner campaign has been dismissed by the visitor. */
export function isTopBannerDismissed(campaignId: string = TOP_BANNER_CAMPAIGN_ID): boolean {
  if (dismissedCampaignIds.has(campaignId)) return true;
  return readPersistedTopBannerDismissed(
    typeof document === 'undefined' ? undefined : document,
    typeof window === 'undefined' ? undefined : window,
    TOP_BANNER_DISMISS_STORAGE_KEY,
    campaignId
  );
}

/** Zero-argument snapshot helper for `useSyncExternalStore`. */
export function getTopBannerDismissedSnapshot(): boolean {
  return isTopBannerDismissed(TOP_BANNER_CAMPAIGN_ID);
}

/** Server snapshot helper for `useSyncExternalStore` to keep SSR/hydration markup consistent. */
export function getTopBannerDismissedServerSnapshot(): boolean {
  return false;
}

function syncDismissedRootAttribute(dismissed: boolean): void {
  if (typeof document === 'undefined') return;
  try {
    if (dismissed) {
      document.documentElement.setAttribute(TOP_BANNER_DISMISSED_ATTR, 'true');
    } else {
      document.documentElement.removeAttribute(TOP_BANNER_DISMISSED_ATTR);
    }
  } catch {
    // Ignore DOM attribute failures in non-browser contexts.
  }
}

function notifyListeners(): void {
  listeners.forEach((listener) => listener());
}

/**
 * Persist dismissal for the active top banner campaign across `.fastgpt.cn`
 * subdomains via cookie plus a localStorage fallback, then notify subscribers.
 */
export function dismissTopBanner(campaignId: string = TOP_BANNER_CAMPAIGN_ID): void {
  dismissedCampaignIds.add(campaignId);

  if (typeof document !== 'undefined') {
    try {
      const parts = [
        `${TOP_BANNER_DISMISS_STORAGE_KEY}=${encodeURIComponent(campaignId)}`,
        'Path=/',
        `Max-Age=${TOP_BANNER_DISMISS_COOKIE_MAX_AGE}`,
        'SameSite=Lax'
      ];
      if (typeof window !== 'undefined') {
        const domain = resolveTopBannerCookieDomain(window.location.hostname);
        if (domain !== null) {
          parts.push(`Domain=${domain}`);
        }
        if (window.location.protocol === 'https:') {
          parts.push('Secure');
        }
      }
      document.cookie = parts.join('; ');
    } catch {
      // In-memory state and localStorage still keep the banner dismissed.
    }
  }

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(TOP_BANNER_DISMISS_STORAGE_KEY, campaignId);
    } catch {
      // In-memory state and cookies still keep the banner dismissed.
    }
  }

  syncDismissedRootAttribute(isTopBannerDismissed(TOP_BANNER_CAMPAIGN_ID));
  notifyListeners();
}

/**
 * Subscribe to top banner dismissal changes within this tab, across same-origin
 * tabs (`storage`), and when returning from cross-subdomain navigation or tabs
 * (`pageshow` bfcache restore and `visibilitychange`).
 */
export function subscribeTopBannerDismissal(listener: () => void): () => void {
  listeners.add(listener);

  if (typeof window === 'undefined') {
    return () => {
      listeners.delete(listener);
    };
  }

  const syncFromPersistedState = () => {
    syncDismissedRootAttribute(isTopBannerDismissed(TOP_BANNER_CAMPAIGN_ID));
    listener();
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== TOP_BANNER_DISMISS_STORAGE_KEY) return;
    syncFromPersistedState();
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    syncFromPersistedState();
  };

  const handleVisibilityChange = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
    syncFromPersistedState();
  };

  window.addEventListener('storage', handleStorage);
  window.addEventListener('pageshow', handlePageShow);

  const canListenVisibility =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    typeof document.removeEventListener === 'function';
  if (canListenVisibility) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener('pageshow', handlePageShow);
    if (canListenVisibility) {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}

/**
 * Synchronous head bootstrap script that hides an already-dismissed top banner
 * before first paint to prevent flash and `--fd-banner-height` layout shift.
 */
export const topBannerBootstrapScript = `(function(readDismissed, key, campaignId, attr) {
  if (readDismissed(document, window, key, campaignId)) {
    try {
      document.documentElement.setAttribute(attr, 'true');
    } catch (_e) {}
  }
})(${readPersistedTopBannerDismissed.toString()}, ${JSON.stringify(TOP_BANNER_DISMISS_STORAGE_KEY)}, ${JSON.stringify(TOP_BANNER_CAMPAIGN_ID)}, ${JSON.stringify(TOP_BANNER_DISMISSED_ATTR)});`;
