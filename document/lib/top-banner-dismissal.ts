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

function readDismissedFromCookie(campaignId: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const rawCookie = document.cookie;
    if (!rawCookie) return false;
    const parts = rawCookie.split(';');
    for (const part of parts) {
      const trimmed = part.trim();
      const separatorIndex = trimmed.indexOf('=');
      if (separatorIndex === -1) continue;
      if (trimmed.slice(0, separatorIndex) !== TOP_BANNER_DISMISS_STORAGE_KEY) continue;
      const rawValue = trimmed.slice(separatorIndex + 1);
      let decoded = rawValue;
      try {
        decoded = decodeURIComponent(rawValue);
      } catch {
        // Fall back to the raw value if the cookie value contains malformed percent-encoding.
      }
      if (decoded === campaignId) return true;
    }
  } catch {
    // Blocked cookie access falls back to localStorage and in-memory state.
  }
  return false;
}

function readDismissedFromLocalStorage(campaignId: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TOP_BANNER_DISMISS_STORAGE_KEY) === campaignId;
  } catch {
    // Blocked localStorage falls back to cookies and in-memory state.
    return false;
  }
}

/** Check whether the active top banner campaign has been dismissed by the visitor. */
export function isTopBannerDismissed(campaignId: string = TOP_BANNER_CAMPAIGN_ID): boolean {
  if (dismissedCampaignIds.has(campaignId)) return true;
  return readDismissedFromCookie(campaignId) || readDismissedFromLocalStorage(campaignId);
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

  syncDismissedRootAttribute(true);
  notifyListeners();
}

/** Subscribe to top banner dismissal changes within this tab and across same-origin tabs. */
export function subscribeTopBannerDismissal(listener: () => void): () => void {
  listeners.add(listener);

  if (typeof window === 'undefined') {
    return () => {
      listeners.delete(listener);
    };
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== TOP_BANNER_DISMISS_STORAGE_KEY) return;
    syncDismissedRootAttribute(isTopBannerDismissed(TOP_BANNER_CAMPAIGN_ID));
    listener();
  };

  window.addEventListener('storage', handleStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', handleStorage);
  };
}

/**
 * Synchronous head bootstrap script that hides an already-dismissed top banner
 * before first paint to prevent flash and `--fd-banner-height` layout shift.
 */
export const topBannerBootstrapScript = `
(function() {
  var key = ${JSON.stringify(TOP_BANNER_DISMISS_STORAGE_KEY)};
  var campaignId = ${JSON.stringify(TOP_BANNER_CAMPAIGN_ID)};
  var attr = ${JSON.stringify(TOP_BANNER_DISMISSED_ATTR)};
  var dismissed = false;
  try {
    var cookies = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < cookies.length; i++) {
      var part = cookies[i].trim();
      var eq = part.indexOf('=');
      if (eq === -1) continue;
      if (part.slice(0, eq) !== key) continue;
      var raw = part.slice(eq + 1);
      var value = raw;
      try {
        value = decodeURIComponent(raw);
      } catch (_e) {}
      if (value === campaignId) {
        dismissed = true;
        break;
      }
    }
  } catch (_e) {}
  if (!dismissed) {
    try {
      if (window.localStorage.getItem(key) === campaignId) {
        dismissed = true;
      }
    } catch (_e) {}
  }
  if (dismissed) {
    document.documentElement.setAttribute(attr, 'true');
  }
})();
`.trim();
