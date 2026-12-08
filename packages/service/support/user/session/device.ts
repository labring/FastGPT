import {
  SessionDeviceInfoSchema,
  type SessionDeviceInfo,
  type SessionDeviceKind
} from '@fastgpt/global/support/user/session/type';
import type { NodeHttpRequest } from '../../../types/http';

type SessionDeviceRequest = Pick<NodeHttpRequest, 'headers'>;

const readHeader = (req: SessionDeviceRequest, name: string): string | undefined => {
  const value = req.headers?.[name];
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) return value.join(' ').trim() || undefined;
  return undefined;
};

const sanitize = (value: string | undefined, maxLen: number): string | undefined => {
  if (!value) return undefined;
  const cleaned = Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? ' ' : char;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || undefined;
};

const CLI_PLATFORM_OS_MAP: Record<string, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
  aix: 'AIX',
  sunos: 'SunOS'
};

/** 解析 FastGPT CLI 上报的 `x-fastgpt-client` 请求头，如 `fastgpt-cli/0.1.0 (darwin-arm64; node/v22.23.2)`。 */
const parseCliHeader = (clientHeader: string): SessionDeviceInfo | undefined => {
  const match = /^fastgpt-cli\/([^\s()]+)(?:\s*\(([^)]+)\))?/i.exec(clientHeader);
  if (!match) return undefined;

  const clientVersion = sanitize(match[1], 32);
  let os: string | undefined;
  let arch: string | undefined;
  let runtime: string | undefined;

  if (match[2]) {
    const parts = match[2]
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean);
    const platformPart = parts[0];
    if (platformPart) {
      const platformMatch = /^([a-z0-9_]+)-([a-z0-9_]+)$/i.exec(platformPart);
      if (platformMatch) {
        const rawOs = platformMatch[1].toLowerCase();
        os = sanitize(CLI_PLATFORM_OS_MAP[rawOs] ?? platformMatch[1], 64);
        arch = sanitize(platformMatch[2], 32);
      } else {
        os = sanitize(platformPart, 64);
      }
    }
    if (parts[1]) {
      runtime = sanitize(parts[1], 64);
    }
  }

  return SessionDeviceInfoSchema.parse({
    clientType: 'cli',
    clientName: 'FastGPT CLI',
    ...(clientVersion ? { clientVersion } : {}),
    ...(os ? { os } : {}),
    ...(arch ? { arch } : {}),
    ...(runtime ? { runtime } : {}),
    deviceKind: 'cli'
  });
};

const BROWSER_RULES: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'WeCom', regex: /(?:wxwork|WeCom)\/([\d.]+)/i },
  { name: 'WeChat', regex: /MicroMessenger\/([\d.]+)/i },
  { name: 'DingTalk', regex: /DingTalk\/([\d.]+)/i },
  { name: 'Feishu', regex: /(?:Lark|Feishu)\/([\d.]+)/i },
  { name: 'Edge', regex: /Edg(?:A|iOS)?\/([\d.]+)/i },
  { name: 'Opera', regex: /(?:OPR|Opera)\/([\d.]+)/i },
  { name: 'Chrome', regex: /(?:Chrome|CriOS)\/([\d.]+)/i },
  { name: 'Firefox', regex: /(?:Firefox|FxiOS)\/([\d.]+)/i },
  { name: 'Safari', regex: /Version\/([\d.]+).*Safari\//i }
];

const parseBrowserOs = ({
  ua,
  secChPlatform
}: {
  ua: string;
  secChPlatform?: string;
}): string | undefined => {
  if (/iPad/i.test(ua)) return 'iPadOS';
  if (/iPhone|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows NT/i.test(ua)) return 'Windows';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  const normalizedHint = secChPlatform?.replace(/^"|"$/g, '').trim();
  return sanitize(normalizedHint, 64);
};

const parseBrowserDeviceKind = ({
  ua,
  os,
  secChMobile
}: {
  ua: string;
  os?: string;
  secChMobile?: string;
}): SessionDeviceKind => {
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
    return 'tablet';
  }
  if (/iPhone|iPod|Mobile/i.test(ua) || secChMobile === '?1') {
    return 'mobile';
  }
  if (os && ['Windows', 'macOS', 'Linux', 'ChromeOS'].includes(os)) {
    return 'desktop';
  }
  return 'unknown';
};

/**
 * 从登录请求头提取结构化的签发设备信息，不落库超长原始 UA，避免存储膨胀。
 * 优先级：FastGPT CLI 显式头 > 浏览器 UA/Client Hints > API 工具 UA > unknown。
 */
export const parseSessionDeviceInfo = (req: SessionDeviceRequest): SessionDeviceInfo => {
  const fastgptClient = readHeader(req, 'x-fastgpt-client');
  if (fastgptClient) {
    const cliDevice = parseCliHeader(fastgptClient);
    if (cliDevice) return cliDevice;
  }

  const ua = readHeader(req, 'user-agent');
  if (!ua) {
    return SessionDeviceInfoSchema.parse({ clientType: 'unknown', deviceKind: 'unknown' });
  }

  const secChPlatform = readHeader(req, 'sec-ch-ua-platform');
  const secChMobile = readHeader(req, 'sec-ch-ua-mobile');

  for (const rule of BROWSER_RULES) {
    const match = rule.regex.exec(ua);
    if (!match) continue;
    const os = parseBrowserOs({ ua, secChPlatform });
    const deviceKind = parseBrowserDeviceKind({ ua, os, secChMobile });
    return SessionDeviceInfoSchema.parse({
      clientType: 'browser',
      clientName: rule.name,
      ...(match[1] ? { clientVersion: sanitize(match[1], 32) } : {}),
      ...(os ? { os } : {}),
      deviceKind
    });
  }

  // 非浏览器常见脚本/HTTP 客户端（如 curl/8.7、PostmanRuntime/7.x、python-requests/2.x、node）
  const apiMatch = /^([A-Za-z0-9._-]+)(?:\/([^\s()]+))?/.exec(ua);
  if (apiMatch) {
    const clientName = sanitize(apiMatch[1], 64);
    const clientVersion = sanitize(apiMatch[2], 32);
    return SessionDeviceInfoSchema.parse({
      clientType: 'api',
      ...(clientName ? { clientName } : {}),
      ...(clientVersion ? { clientVersion } : {}),
      deviceKind: 'unknown'
    });
  }

  return SessionDeviceInfoSchema.parse({ clientType: 'unknown', deviceKind: 'unknown' });
};
