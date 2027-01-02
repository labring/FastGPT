import type http from 'http';
import { isIP } from 'net';
import tls from 'tls';
import { HttpProxyAgent, type HttpProxyAgentOptions } from 'http-proxy-agent';
import { HttpsProxyAgent, type HttpsProxyAgentOptions } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { ProxyAgent as UndiciProxyAgent } from 'undici';
import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import {
  createOutboundProxyConfigError,
  parseSupportedOutboundProxyUrl,
  PROXY_AUTHORIZATION_HEADER,
  resolveValidatedHttpForwardTargetUri,
  SUPPORTED_SOCKS5_PROXY_PROTOCOLS
} from '@fastgpt/global/common/proxy/utils';

type HttpProxyConnectArgs = Parameters<HttpProxyAgent<string>['connect']>;
type HttpProxySetRequestPropsArgs = Parameters<HttpProxyAgent<string>['setRequestProps']>;
type HttpsProxyConnectArgs = Parameters<HttpsProxyAgent<string>['connect']>;
type SocksProxyConnectArgs = Parameters<SocksProxyAgent['connect']>;

/** 出站代理自身建连与鉴权正常，但远端目标被代理拒绝（如 SOCKS5 目标不可达）。 */
class OutboundProxyTargetRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundProxyTargetRejectionError';
  }
}

export const isOutboundProxyTargetRejectionError = (error: unknown): boolean =>
  error instanceof OutboundProxyTargetRejectionError;

/** 等待 https:// 转发代理的 TLS 握手完成，避免代理证书失败在 connect() 返回后被误判为目标站点异常。 */
const waitForProxyTlsHandshake = (
  socket: tls.TLSSocket,
  req: http.ClientRequest
): Promise<void> => {
  if (socket.authorized) {
    return Promise.resolve();
  }
  if (socket.destroyed || req.destroyed) {
    return Promise.reject(new Error('Proxy TLS socket closed before handshake completed'));
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      socket.off('secureConnect', onSecureConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
      req.off('close', onReqClose);
    };
    const onSecureConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Proxy TLS socket closed before handshake completed'));
    };
    const onReqClose = () => {
      cleanup();
      socket.destroy();
      reject(new Error('Request closed during proxy TLS handshake'));
    };

    socket.once('secureConnect', onSecureConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
    req.once('close', onReqClose);
  });
};

const buildProxyTlsOptions = (proxyUrl: URL): { rejectUnauthorized: true; servername?: string } => {
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, '');
  return {
    // 代理层 TLS 证书始终严格校验，并为域名形式的 https:// 代理补齐 SNI。
    rejectUnauthorized: true,
    ...(proxyUrl.protocol === 'https:' && !isIP(proxyHost) ? { servername: proxyHost } : {})
  };
};

/**
 * 面向明文 HTTP 目标的转发代理 Agent：
 * 仅覆写 setRequestProps，基于已通过 SSRF 预检的 targetUrl 锁定 Host 与绝对转发 URI，
 * 阻断 `//127.0.0.1`、`/\\...` 路径二次解析绕过；不触碰 Node 私有 _header。
 */
class PinnedHttpProxyAgent extends HttpProxyAgent<string> {
  private readonly targetUrl: URL;

  constructor(proxyUrl: URL, targetUrl: URL, opts?: HttpProxyAgentOptions<string>) {
    super(proxyUrl, {
      ...opts,
      ...buildProxyTlsOptions(proxyUrl)
    });
    this.targetUrl = targetUrl;
  }

  override setRequestProps(
    req: HttpProxySetRequestPropsArgs[0],
    opts: HttpProxySetRequestPropsArgs[1]
  ): void {
    const validatedHref = resolveValidatedHttpForwardTargetUri({
      targetUrl: this.targetUrl,
      requestPath: req.path
    });
    const targetPort = this.targetUrl.port ? Number(this.targetUrl.port) : 80;
    req.setHeader('host', this.targetUrl.host);
    req.path = validatedHref;
    super.setRequestProps(req, {
      ...opts,
      secureEndpoint: false,
      port: targetPort
    });
    req.path = resolveValidatedHttpForwardTargetUri({
      targetUrl: this.targetUrl,
      requestPath: req.path
    });
  }

  override async connect(req: HttpProxyConnectArgs[0], opts: HttpProxyConnectArgs[1]) {
    try {
      const socket = await super.connect(req, opts);
      // HttpProxyAgent.connect 只等待 TCP connect，https:// 代理的 TLS 握手在其后进行；
      // 在代理建连阶段等待 secureConnect，确保代理证书/握手失败归类为实例代理系统故障。
      if (this.proxy.protocol === 'https:' && socket instanceof tls.TLSSocket) {
        await waitForProxyTlsHandshake(socket, req);
      }
      return socket;
    } catch (error) {
      if (req.destroyed || isServerConfigError(error)) {
        throw error;
      }
      throw createOutboundProxyConfigError(
        this.proxy.protocol === 'https:'
          ? 'Outbound proxy TLS handshake or connection failed'
          : 'Outbound proxy connection failed',
        error
      );
    }
  }
}

/**
 * 面向 HTTPS 目标的双层 TLS 代理 Agent：
 * - 外层连接 https:// 代理服务器时始终严格校验证书（HttpsProxyAgent 内置域名 SNI）；
 * - 内层隧道连接目标站点时再应用调用方传入的 targetRejectUnauthorized。
 */
class TwoLayerHttpsProxyAgent extends HttpsProxyAgent<string> {
  private readonly targetRejectUnauthorized: boolean;

  constructor(
    proxyUrl: URL,
    opts: HttpsProxyAgentOptions<string> & { targetRejectUnauthorized: boolean }
  ) {
    const { targetRejectUnauthorized, ...rest } = opts;
    super(proxyUrl, {
      ...rest,
      rejectUnauthorized: true
    });
    this.targetRejectUnauthorized = targetRejectUnauthorized;
  }

  override async connect(req: HttpsProxyConnectArgs[0], opts: HttpsProxyConnectArgs[1]) {
    try {
      // super.connect() 仅覆盖代理建连、外层代理 TLS 握手与 CONNECT 协商；
      // 隧道建立后返回的内层目标 tls.Socket 在本函数返回后才执行目标 TLS 握手，不受此 catch 影响。
      return await super.connect(
        req,
        opts.secureEndpoint
          ? {
              ...opts,
              rejectUnauthorized: this.targetRejectUnauthorized
            }
          : opts
      );
    } catch (error) {
      if (req.destroyed || isServerConfigError(error)) {
        throw error;
      }
      throw createOutboundProxyConfigError('Outbound proxy connection failed', error);
    }
  }
}

class TwoLayerSocksProxyAgent extends SocksProxyAgent {
  private readonly targetRejectUnauthorized: boolean;

  constructor(proxyUrl: URL, targetRejectUnauthorized: boolean) {
    // socks-proxy-agent 对 socks5:// 会先走本机 dns.lookup，仅 socks5h:// 与 socks:// 委托代理侧解析域名。
    const normalizedUri =
      proxyUrl.protocol === 'socks5:'
        ? proxyUrl.href.replace(/^socks5:/i, 'socks5h:')
        : proxyUrl.href;
    super(normalizedUri);
    this.targetRejectUnauthorized = targetRejectUnauthorized;
  }

  override async connect(req: SocksProxyConnectArgs[0], opts: SocksProxyConnectArgs[1]) {
    try {
      return await super.connect(
        req,
        opts.secureEndpoint
          ? {
              ...opts,
              rejectUnauthorized: this.targetRejectUnauthorized
            }
          : opts
      );
    } catch (error) {
      if (req.destroyed || isServerConfigError(error)) {
        throw error;
      }
      if (error instanceof Error && error.message.startsWith('Socks5 proxy rejected connection')) {
        // 剥离 SocksClientError.options（含代理主机与凭据），保留远端目标拒绝语义。
        throw new OutboundProxyTargetRejectionError(error.message);
      }
      const isAuthFailure =
        error instanceof Error &&
        (error.message.includes('Socks5 Authentication failed') ||
          error.message.includes('no accepted authentication type'));
      throw createOutboundProxyConfigError(
        isAuthFailure ? 'Outbound proxy authentication failed' : 'Outbound proxy connection failed',
        error
      );
    }
  }
}

/**
 * 为 undici 客户端构造统一的出站 ProxyAgent。
 *
 * undici 的 Socks5ProxyAgent 始终由代理侧解析目标域名，但仅接受 socks:/socks5: 协议名；
 * 这里将 socks5h: 归一化为 socks5:，使各端对 socks5:// 与 socks5h:// 保持一致语义。
 */
export const createUndiciOutboundProxyAgent = (proxyUrl: string | URL): UndiciProxyAgent => {
  const parsed = parseSupportedOutboundProxyUrl(proxyUrl);
  const normalizedUri =
    parsed.protocol === 'socks5h:' ? parsed.href.replace(/^socks5h:/i, 'socks5:') : parsed.href;
  return new UndiciProxyAgent({ uri: normalizedUri, proxyTunnel: false });
};

/**
 * 为 Node http/https 客户端（共享 Axios 与 crawlWebsite）构造统一的单跳出站代理 Agent。
 *
 * 直接组合基础代理 Agent 以精确隔离两层 TLS 与转发目标校验：
 * - SOCKS5 统一将 socks5: 归一化为 socks5h:，由代理侧解析目标域名，不触发本机 DNS；
 * - 明文 HTTP 目标使用 PinnedHttpProxyAgent 锁定已预检的转发目标并在 https:// 代理上发送 SNI；
 * - HTTPS 目标使用 TwoLayerHttpsProxyAgent，保持代理层 TLS 严格校验、仅对目标站点应用 rejectUnauthorized；
 * - 代理认证头通过 headers 选项仅注入代理建连/转发阶段，避免泄露到目标站点或直连跳转。
 */
export const createNodeOutboundProxyAgent = ({
  targetUrl,
  proxyUrl,
  rejectUnauthorized,
  proxyAuthorization
}: {
  targetUrl: URL;
  proxyUrl: string | URL;
  rejectUnauthorized: boolean;
  proxyAuthorization?: string;
}): http.Agent => {
  const parsedProxy = parseSupportedOutboundProxyUrl(proxyUrl);

  if (SUPPORTED_SOCKS5_PROXY_PROTOCOLS.has(parsedProxy.protocol)) {
    return new TwoLayerSocksProxyAgent(parsedProxy, rejectUnauthorized);
  }

  const headersOption = proxyAuthorization
    ? { headers: () => ({ [PROXY_AUTHORIZATION_HEADER]: proxyAuthorization }) }
    : {};

  if (targetUrl.protocol === 'https:') {
    return new TwoLayerHttpsProxyAgent(parsedProxy, {
      ...headersOption,
      targetRejectUnauthorized: rejectUnauthorized
    });
  }

  return new PinnedHttpProxyAgent(parsedProxy, targetUrl, headersOption);
};

/** 判断 Agent 是否为共享出站代理工厂构造的 HTTP/HTTPS 代理（用于识别代理返回的 407）。 */
export const isHttpOutboundProxyAgent = (agent: unknown): boolean =>
  agent instanceof PinnedHttpProxyAgent || agent instanceof TwoLayerHttpsProxyAgent;
