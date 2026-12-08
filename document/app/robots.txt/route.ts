import { NextResponse } from 'next/server';
import { getFastGPTHomeOrigin, getFastGPTDocsOrigin } from '@/lib/fastgpt-home-url';

export const dynamic = 'force-static';

export function GET() {
  const homeDomain = getFastGPTHomeOrigin();
  const domain = getFastGPTDocsOrigin();
  const isCN = homeDomain.includes('.cn');

  let content: string;

  if (isCN) {
    // The mainland docs site targets Simplified-Chinese developers who search
    // on Baidu, Bing *and* Google. Blocking Googlebot here (the previous
    // policy) removed the whole Chinese documentation from Google's index.
    content = `User-Agent: *
Allow: /
Disallow: /api/

Host: ${domain}
Sitemap: ${domain}/sitemap.xml
`;
  } else {
    // Bing is a first-class source for English docs. Blocking bingbot made
    // the entire international documentation invisible on Bing.
    content = `User-Agent: *
Allow: /
Disallow: /api/

Sitemap: ${domain}/sitemap.xml
`;
  }

  return new NextResponse(content, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
