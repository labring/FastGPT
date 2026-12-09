import { NextResponse } from 'next/server';
import { getFastGPTDocsOrigin, isPreviewDocsSite } from '@/lib/fastgpt-home-url';

export const dynamic = 'force-static';

const ROBOTS_CACHE_CONTROL = 'public, max-age=300, s-maxage=3600, must-revalidate';
const PREVIEW_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

const AI_SEARCH_AGENTS = [
  '*',
  'OAI-SearchBot',
  'GPTBot',
  'ChatGPT-User',
  'PerplexityBot',
  'ClaudeBot',
  'Google-Extended',
  'Applebot-Extended',
  'Amazonbot'
];

/** Emit host-specific crawler directives on production and block indexing on preview builds. */
export function GET() {
  if (isPreviewDocsSite()) {
    return new NextResponse('User-agent: *\nAllow: /\n', {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': PREVIEW_CACHE_CONTROL,
        'X-Robots-Tag': 'noindex, nofollow'
      }
    });
  }

  const domain = getFastGPTDocsOrigin();
  const rules = AI_SEARCH_AGENTS.map(
    (agent) => `User-Agent: ${agent}\nAllow: /\nDisallow: /api/`
  ).join('\n\n');
  const content = `# AI Context: ${domain}/llms.txt
# Pricing & Editions: ${domain}/pricing.md
# OpenAPI 3.1 Spec: ${domain}/openapi.json

${rules}

Sitemap: ${domain}/sitemap.xml
`;

  return new NextResponse(content, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      // 限制 CDN 边缘缓存时长，防止 Next.js force-static 默认 1 年 s-maxage 锁死历史 robots.txt
      'Cache-Control': ROBOTS_CACHE_CONTROL
    }
  });
}
