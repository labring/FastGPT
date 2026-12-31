/**
 * 判断字符串是否为以 http:// 或 https:// 开头的网络链接
 */
export const isHttpUrl = (url?: string): boolean => {
  if (!url || typeof url !== 'string') return false;
  return /^https?:\/\//i.test(url.trim());
};

/**
 * 判断字符串是否为完整、可解析的 http/https 地址（必须显式带协议）。
 *
 * 与 `isHttpUrl` 的区别：后者只检查前缀，本函数还会用 `URL` 解析，
 * 以拦截 `https://` 这类缺少 host 的输入。用于保存前的严格校验。
 */
export const isValidHttpUrl = (url?: string): boolean => {
  const trimmed = url?.trim();
  if (!trimmed || !isHttpUrl(trimmed)) return false;

  try {
    new URL(trimmed);
    return true;
  } catch {
    return false;
  }
};

/** 子服务基地址会追加固定路径，因此不能包含认证信息、查询参数或片段。 */
export const isValidServiceBaseUrl = (url?: string): boolean => {
  const trimmed = url?.trim();
  if (!trimmed || !isValidHttpUrl(trimmed) || /[?#\\"\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }

  const parsed = new URL(trimmed);
  return parsed.username === '' && parsed.password === '';
};

/**
 * 为缺少协议头的地址补全 `https://`。
 *
 * 用于三方知识库 baseUrl 的归一化：schema 解析时统一补全，存量裸域名也不会在
 * axios / `new URL()` 处抛 `ERR_INVALID_URL`。
 * 已带任意显式协议的地址原样返回（避免把 `ftp://x` 拼成 `https://ftp://x`），
 * 协议相对地址 `//host` 按 https 处理。
 */
export const ensureHttpProtocol = (url?: string): string => {
  const trimmed = url?.trim() ?? '';
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed.replace(/^\/+/, '')}`;
};

export const stripUrlTrailingSlash = (value?: string) => value?.replace(/\/+$/, '') || '';

export type ParsedHttpUrlEndpoint = {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: string;
  origin: string;
};

export type ParsedHostHeader = {
  hostname: string;
  port: string;
};

const MAX_HOST_HEADER_LEN = 300;
const MAX_FORWARDED_HOST_TAIL_HOPS = 15;
const BAD_HOST_HEADER_RE = /[/?#@,\s\\\u0000-\u001f\u007f]/;

/** 归一化主机名（小写、剥离 IPv6 方括号与 FQDN 尾点），供同源/跨源主机比对复用。 */
const normalizeHostname = (hostname: string): string =>
  hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

/** 解析合法 HTTP(S) URL 的协议、归一化主机名、显式端口与 origin。 */
export const parseHttpUrlEndpoint = (rawUrl?: string): ParsedHttpUrlEndpoint | undefined => {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return undefined;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.origin || parsed.origin === 'null') return undefined;
    const hostname = normalizeHostname(parsed.hostname);
    if (!hostname) return undefined;

    return {
      protocol: parsed.protocol,
      hostname,
      port: parsed.port,
      origin: parsed.origin
    };
  } catch {
    return undefined;
  }
};

/** 解析单个 HTTP Host 头段（`host[:port]`），拒绝路径/凭据/逗号/控制字符并规范化显式端口。 */
export const parseHostHeaderToken = (rawHost?: string): ParsedHostHeader | undefined => {
  const trimmed = typeof rawHost === 'string' ? rawHost.trim() : '';
  if (
    !trimmed ||
    trimmed.length > MAX_HOST_HEADER_LEN ||
    trimmed.endsWith(':') ||
    BAD_HOST_HEADER_RE.test(trimmed)
  ) {
    return undefined;
  }

  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }

    const hostname = normalizeHostname(parsed.hostname);
    if (!hostname) return undefined;
    return {
      hostname,
      port: parsed.port || (/:(\d+)$/.test(trimmed) ? '80' : '')
    };
  } catch {
    return undefined;
  }
};

/** 判断已解析的 Host 头与 HTTP(S) URL 端点是否命中同一主机及有效端口。 */
export const hostMatchesHttpUrlEndpoint = (
  candidate: ParsedHostHeader,
  endpoint: ParsedHttpUrlEndpoint
): boolean => {
  if (candidate.hostname !== endpoint.hostname) return false;
  if (!candidate.port) return endpoint.port === '';

  const expectedPort = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
  return candidate.port === expectedPort;
};

/** 从 HTTP 请求头提取候选站点源（Origin、首跳 Host 与 X-Forwarded-Host 首跳及末 15 跳）。 */
export const extractRequestOrigins = (
  headers?: Record<string, string | string[] | undefined>
): string[] => {
  if (!headers) return [];
  const read = (key: string) =>
    (Array.isArray(headers[key]) ? headers[key] : headers[key] ? [headers[key]] : [])
      .flatMap((value) => value.split(','))
      .map((value) => value.trim())
      .filter(Boolean);
  const out = new Set<string>();
  const originEndpoint = parseHttpUrlEndpoint(read('origin')[0]);
  if (originEndpoint) out.add(originEndpoint.origin);
  const forwarded = read('x-forwarded-host');
  const tail = forwarded.length
    ? [forwarded[0], ...forwarded.slice(-MAX_FORWARDED_HOST_TAIL_HOPS)]
    : [];
  for (const host of [...read('host').slice(0, 1), ...tail]) {
    if (parseHostHeaderToken(host)) out.add(`http://${host.toLowerCase()}`);
  }
  return [...out];
};

const ALLOWED_PROTOCOLS = new Set(['http', 'https', 'mailto', 'tel', 'cite', 'quote']);

/**
 * 校验 Markdown 中的链接 href 是否安全
 * 防止 javascript:、vbscript:、data: 等伪协议导致的 XSS 或恶意跳转
 */
export const isSafeHref = (href?: string): boolean => {
  if (!href || typeof href !== 'string') return false;

  const trimmed = href.trim();
  if (!trimmed) return false;

  const checkProtocol = (str: string) => {
    // 仅当包含 & 时才解析可能存在的 HTML 实体，避免常规链接额外正则开销
    let decodedHtml = str;
    if (str.includes('&')) {
      decodedHtml = str
        .replace(/&colon;?/gi, ':')
        .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_, hex, dec) => {
          const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
          return String.fromCharCode(code);
        });
    }

    // 移除空白符和所有控制字符（WHATWG URL 标准规定协议中出现的空白与 C0 控制符会被浏览器忽略）
    const stripped = decodedHtml.replace(/[\u0000-\u0020\u007F-\u009F\s]+/g, '');

    const colonIndex = stripped.indexOf(':');
    const questionMarkIndex = stripped.indexOf('?');
    const hashIndex = stripped.indexOf('#');
    const slashIndex = stripped.indexOf('/');

    // 若无冒号，或冒号出现在斜杠、问号、井号之后，则属于相对路径、参数或锚点，而非协议
    const isRelative =
      colonIndex === -1 ||
      (slashIndex !== -1 && colonIndex > slashIndex) ||
      (questionMarkIndex !== -1 && colonIndex > questionMarkIndex) ||
      (hashIndex !== -1 && colonIndex > hashIndex);

    if (isRelative) return true;

    const protocol = stripped.slice(0, colonIndex).toLowerCase();
    return ALLOWED_PROTOCOLS.has(protocol);
  };

  if (!checkProtocol(trimmed)) return false;

  // 仅当包含 % 时，针对 URL 编码绕过（如 javascript%3A 或 %6a%61%76%61...）进行二次解码校验
  if (trimmed.includes('%')) {
    try {
      const decoded = decodeURIComponent(trimmed);
      if (decoded !== trimmed && !checkProtocol(decoded)) {
        return false;
      }
    } catch {
      // 非 UTF-8 的百分号编码（如 GBK 编码的中文查询参数 %D6%D0%CE%C4）是合法链接，
      // 只是 decodeURIComponent 解不出来。协议名、冒号和空白都是 ASCII，
      // 这里只解码 %00-%7F 后再校验一次，编码混淆的伪协议仍会被拦下。
      const asciiDecoded = trimmed.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))
      );
      if (!checkProtocol(asciiDecoded)) {
        return false;
      }
    }
  }

  return true;
};

/**
 * 校验 Markdown 中的图片 src 是否安全
 * 允许 http/https、相对路径、以及用于预览的合法图片 data URI
 */
export const isSafeImgSrc = (src?: string): boolean => {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;

  if (/^data:image\/[a-zA-Z0-9+.-]+;base64,/i.test(trimmed)) {
    return true;
  }

  return isSafeHref(trimmed);
};
