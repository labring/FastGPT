import { createMDX } from 'fumadocs-mdx/next';
import type { NextConfig } from 'next';

const withMDX = createMDX();

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingIncludes: {
    // Node 24 resolves @swc/helpers through module-sync, but Next 15 does not trace all ESM helpers.
    '*': [
      './node_modules/.pnpm/@swc+helpers@*/node_modules/@swc/helpers/esm/**/*',
      '../node_modules/.pnpm/@swc+helpers@*/node_modules/@swc/helpers/esm/**/*',
    ],
  },
  reactStrictMode: true,
  compress: true,
  skipTrailingSlashRedirect: true,
  async headers() {
    const discoveryCacheControl = {
      key: 'Cache-Control',
      // 覆盖 Next.js force-static 路由默认的 s-maxage=31536000，确保 Cloudflare 边缘及时刷新
      value: 'public, max-age=300, s-maxage=3600, must-revalidate',
    };
    return [
      {
        source: '/deploy/:path*',
        headers: [
          {
            key: 'Content-Type',
            value: 'text/plain; charset=utf-8',
          },
          {
            key: 'X-Robots-Tag',
            value: 'noindex',
          },
        ],
      },
      ...[
        '/cli/skill.md',
        '/skills/:path*',
      ].map((source) => ({
        source,
        headers: [
          {
            key: 'X-Robots-Tag',
            value: 'noindex',
          },
        ],
      })),
      ...[
        '/robots.txt',
        '/sitemap.xml',
        '/llms.txt',
        '/llms-full.txt',
        '/llms-guide.txt',
        '/llms-openapi.txt',
        '/llms-self-host.txt',
        '/openapi.json',
        '/pricing.md',
      ].map((source) => ({
        source,
        headers: [discoveryCacheControl],
      })),
    ];
  },
  images: {
    unoptimized: true,
    dangerouslyAllowSVG: true,
    domains: ['oss.laf.run', 'static.ppinfra.com', 'cdn.jsdelivr.net'],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'oss.laf.run',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'static.ppinfra.com',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'cdn.jsdelivr.net',
        port: '',
        pathname: '/**',
      },
    ],
  },
};

export default withMDX(config);
