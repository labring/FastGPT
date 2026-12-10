type OAuthCallbackLocale = 'en' | 'zh-CN';

export type OAuthCallbackReason =
  | 'success'
  | 'completed'
  | 'oauthError'
  | 'stateMismatch'
  | 'missingCode';

type CallbackCopy = {
  successTitle: string;
  successDesc: string;
  closeHint: string;
  failedTitle: string;
  retryHint: string;
  errors: {
    oauthError: string;
    stateMismatch: string;
    missingCode: string;
  };
};

const CALLBACK_LOCALE_COPY: Record<OAuthCallbackLocale, CallbackCopy> = {
  en: {
    successTitle: 'Authorization Successful',
    successDesc: 'FastGPT CLI is now authorized to sign in with your FastGPT account.',
    closeHint: 'You may close this page and return to your terminal.',
    failedTitle: 'Authorization Failed',
    retryHint: 'Return to your terminal and run the command below to start again:',
    errors: {
      oauthError: 'OAuth authorization was not completed.',
      stateMismatch:
        'State verification failed. Return to your terminal and run fastgpt login again.',
      missingCode: 'Missing authorization code. Return to your terminal and try again.'
    }
  },
  'zh-CN': {
    successTitle: '授权成功',
    successDesc: '已允许 FastGPT CLI 使用您的 FastGPT 账号登录',
    closeHint: '您可以关闭此页面并返回终端',
    failedTitle: '授权失败',
    retryHint: '请返回终端重新执行以下命令发起登录',
    errors: {
      oauthError: '授权未能完成，请返回终端重新发起登录。',
      stateMismatch: '安全校验未通过（state 不匹配），请返回终端重新发起登录。',
      missingCode: '回调参数缺少授权码，请返回终端重新发起登录。'
    }
  }
};

const FASTGPT_LOGO_SVG = `<svg width="22" height="22" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<path d="M21.5938 10.9C21.5938 9.45229 21.1475 8.03706 20.3113 6.8333C19.4751 5.62954 18.2866 4.69132 16.8961 4.13729C15.5056 3.58326 13.9755 3.4383 12.4993 3.72075C11.0231 4.00319 9.66715 4.70034 8.60288 5.72406C7.53861 6.74777 6.81384 8.05206 6.52021 9.47199C6.22658 10.8919 6.37728 12.3637 6.95326 13.7013C7.52923 15.0388 8.50462 16.182 9.75606 16.9864C11.0075 17.7907 12.4788 18.22 13.9839 18.22V10.9H21.5938Z" fill="url(#fg_p0)"/>
<path d="M29.6263 10.9C29.6263 9.93877 29.4498 8.98691 29.1069 8.09882C28.764 7.21072 28.2613 6.40377 27.6277 5.72405C26.9941 5.04433 26.2418 4.50515 25.414 4.13729C24.5861 3.76943 23.6987 3.58009 22.8027 3.58009C21.9066 3.58009 21.0192 3.76943 20.1913 4.13729C19.3635 4.50515 18.6112 5.04434 17.9776 5.72406C17.344 6.40378 16.8413 7.21072 16.4984 8.09882C16.1555 8.98692 15.979 9.93877 15.979 10.9L29.6263 10.9Z" fill="url(#fg_p1)"/>
<path d="M28.3745 22.634C28.3745 21.8174 28.2342 21.0087 27.9617 20.2543C27.6892 19.4998 27.2898 18.8143 26.7863 18.2368C26.2828 17.6594 25.685 17.2013 25.0272 16.8888C24.3693 16.5763 23.6642 16.4155 22.9521 16.4155V22.634H28.3745Z" fill="url(#fg_p2)"/>
<path d="M13.9836 20.3912C12.9843 20.3912 11.9947 20.5635 11.0715 20.8985C10.1482 21.2334 9.30926 21.7242 8.60262 22.3431C7.89597 22.9619 7.33543 23.6966 6.95299 24.5051C6.57056 25.3137 6.37372 26.1803 6.37372 27.0554C6.37372 27.9306 6.57056 28.7972 6.95299 29.6057C7.33543 30.4143 7.89597 31.1489 8.60262 31.7678C9.30926 32.3866 10.1482 32.8775 11.0715 33.2124C11.9947 33.5473 12.9843 33.7197 13.9836 33.7197L13.9836 20.3912Z" fill="url(#fg_p3)"/>
<path d="M13.9837 10.6101L13.9837 26.9823L6.3736 26.9823L6.3736 10.6101H13.9837Z" fill="url(#fg_p4)"/>
<path d="M23.0327 10.8988L13.8973 10.8988L13.8973 3.58008L23.0327 3.58008V10.8988Z" fill="url(#fg_p5)"/>
<path d="M23.0327 22.6316H17.9771V16.4155L23.0327 16.4155V22.6316Z" fill="url(#fg_p6)"/>
<defs>
<linearGradient id="fg_p0" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p1" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p2" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p3" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p4" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p5" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
<linearGradient id="fg_p6" x1="18" y1="3.58008" x2="18" y2="33.7197" gradientUnits="userSpaceOnUse"><stop stop-color="#326DFF"/><stop offset="1" stop-color="#8EAEFF"/></linearGradient>
</defs>
</svg>`;

const ERROR_BADGE_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <circle cx="12" cy="12" r="10" fill="#FEF2F2" stroke="#DC2626" stroke-width="1.75" />
  <path d="M12 7.5V12.5" stroke="#DC2626" stroke-width="2" stroke-linecap="round" />
  <circle cx="12" cy="16" r="1.15" fill="#DC2626" />
</svg>`;

const escapeHtml = (input: string): string =>
  input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const safeJsonForInlineScript = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

/** 将常见语言标签归一化为 CLI Loopback 回调页支持的中/英文。 */
const normalizeOAuthCallbackLocale = (raw?: string | null): OAuthCallbackLocale | undefined => {
  if (!raw) return undefined;
  const tag = raw.trim().toLowerCase().replace(/_/g, '-');
  if (!tag) return undefined;
  if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN';
  if (tag === 'en' || tag.startsWith('en-')) return 'en';
  return undefined;
};

/**
 * 解析回调页初始语言：
 * 优先尊重用户 CLI 显式 `--language`，其次按浏览器 `Accept-Language` 权重匹配，缺省回退 `en`。
 */
export const resolveOAuthCallbackLocale = ({
  explicitLocale,
  acceptLanguage
}: {
  explicitLocale?: string;
  acceptLanguage?: string | string[];
}): OAuthCallbackLocale => {
  const direct = normalizeOAuthCallbackLocale(explicitLocale);
  if (direct) return direct;

  const headerValue = Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage;
  if (headerValue) {
    const weighted = headerValue
      .split(',')
      .map((part, idx) => {
        const [rawTag, ...params] = part.trim().split(';');
        const qParam = params.find((p) => p.trim().startsWith('q='));
        const q = qParam ? Number(qParam.trim().slice(2)) : 1;
        return {
          tag: rawTag?.trim() ?? '',
          q: Number.isFinite(q) ? q : 0,
          idx
        };
      })
      .filter((item) => item.tag && item.q > 0)
      .sort((a, b) => b.q - a.q || a.idx - b.idx);

    for (const item of weighted) {
      const matched = normalizeOAuthCallbackLocale(item.tag);
      if (matched) return matched;
    }
  }

  return 'en';
};

const getViewStrings = ({
  copy,
  reason,
  errorCode
}: {
  copy: CallbackCopy;
  reason: OAuthCallbackReason;
  errorCode?: string;
}) => {
  const isError = reason !== 'success' && reason !== 'completed';
  if (!isError) {
    return {
      isError: false,
      title: copy.successTitle,
      primaryText: copy.successDesc,
      hintText: copy.closeHint
    };
  }
  const baseErr =
    reason === 'stateMismatch'
      ? copy.errors.stateMismatch
      : reason === 'missingCode'
        ? copy.errors.missingCode
        : copy.errors.oauthError;

  return {
    isError: true,
    title: copy.failedTitle,
    primaryText: errorCode ? `${baseErr} (${errorCode})` : baseErr,
    hintText: copy.retryHint
  };
};

/** 渲染与 Figma 授权结果页对齐的 CLI Loopback 回调页（支持中英文自动适配）。 */
export const renderOAuthCallbackHtml = ({
  locale,
  reason,
  errorCode
}: {
  locale: OAuthCallbackLocale;
  reason: OAuthCallbackReason;
  errorCode?: string;
}): string => {
  const activeCopy = CALLBACK_LOCALE_COPY[locale];
  const initial = getViewStrings({ copy: activeCopy, reason, errorCode });

  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(initial.title)} - FastGPT</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #ffffff;
      color: #111824;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      overflow-x: hidden;
    }
    .ambient-bg {
      position: fixed;
      inset: 0 0 auto 0;
      height: 510px;
      pointer-events: none;
      background:
        radial-gradient(540px 260px at 36% 12%, rgba(96, 165, 250, 0.16) 0%, rgba(96, 165, 250, 0) 72%),
        radial-gradient(520px 260px at 64% 10%, rgba(167, 139, 250, 0.16) 0%, rgba(167, 139, 250, 0) 72%);
    }
    .card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 580px;
      background: #ffffff;
      border-radius: 16px;
      padding: 90px;
      box-shadow: 0 16px 40px rgba(30, 64, 175, 0.10), 0 1px 3px rgba(15, 23, 42, 0.06);
      display: flex;
      flex-direction: column;
      gap: 24px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-icon {
      width: 30px;
      height: 30px;
      border-radius: 6px;
      border: 1px solid rgba(62, 68, 215, 0.05);
      background: linear-gradient(180deg, rgba(249, 249, 249, 0.2) 0%, rgba(233, 233, 233, 0.2) 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .brand-name { font-size: 18px; font-weight: 600; line-height: 26px; color: #000000; }
    .title-row { display: flex; align-items: center; gap: 10px; }
    h1 { margin: 0; font-size: 24px; font-weight: 500; line-height: 32px; color: #000000; }
    .copy-group { display: flex; flex-direction: column; gap: 14px; }
    .desc { margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; color: #111824; }
    .hint { margin: 0; font-size: 14px; font-weight: 400; line-height: 20px; color: #667085; }
    .cmd-box {
      width: 100%;
      padding: 10px 14px;
      border-radius: 6px;
      background: #f4f6fa;
      border: 1px solid #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 13px;
      font-weight: 500;
      color: #334155;
    }
    @media (max-width: 640px) {
      .card {
        min-height: 100vh;
        justify-content: center;
        border-radius: 0;
        box-shadow: none;
        padding: 40px 28px;
      }
    }
  </style>
</head>
<body>
  <div class="ambient-bg" aria-hidden="true"></div>

  <main class="card">
    <div class="brand">
      <div class="brand-icon">${FASTGPT_LOGO_SVG}</div>
      <div class="brand-name">FastGPT</div>
    </div>

    <div class="title-row">
      ${initial.isError ? ERROR_BADGE_SVG : ''}
      <h1 id="pageTitle">${escapeHtml(initial.title)}</h1>
    </div>

    <div class="copy-group">
      <p class="desc" id="primaryDesc">${escapeHtml(initial.primaryText)}</p>
      <p class="hint" id="hintDesc">${escapeHtml(initial.hintText)}</p>
    </div>

    ${initial.isError ? '<div class="cmd-box">$ fastgpt login</div>' : ''}
  </main>

  <script>
    (function () {
      var COPY = ${safeJsonForInlineScript(CALLBACK_LOCALE_COPY)};
      var REASON = ${safeJsonForInlineScript(reason)};
      var ERROR_CODE = ${safeJsonForInlineScript(errorCode ?? '')};
      var IS_ERROR = ${initial.isError ? 'true' : 'false'};

      if (!window.location.hash) return;
      var m = window.location.hash.match(/(?:^#|&)lang=([^&]+)/);
      if (!m || !m[1]) return;

      var mappedLang = '';
      try {
        var rawLang = decodeURIComponent(m[1]).toLowerCase();
        mappedLang = rawLang.indexOf('zh') === 0 ? 'zh-CN' : (rawLang.indexOf('en') === 0 ? 'en' : '');
      } catch (e) {}
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }

      var entry = mappedLang && COPY[mappedLang];
      if (!entry) return;
      document.documentElement.lang = mappedLang;

      var title = IS_ERROR ? entry.failedTitle : entry.successTitle;
      var baseErr =
        REASON === 'stateMismatch'
          ? entry.errors.stateMismatch
          : REASON === 'missingCode'
            ? entry.errors.missingCode
            : entry.errors.oauthError;
      var desc = IS_ERROR
        ? (ERROR_CODE ? baseErr + ' (' + ERROR_CODE + ')' : baseErr)
        : entry.successDesc;
      var hint = IS_ERROR ? entry.retryHint : entry.closeHint;

      document.title = title + ' - FastGPT';
      document.getElementById('pageTitle').textContent = title;
      document.getElementById('primaryDesc').textContent = desc;
      document.getElementById('hintDesc').textContent = hint;
    })();
  </script>
</body>
</html>`;
};
