import React from 'react';
import type { GetServerSideProps } from 'next';
import Head from 'next/head';
import { parseLocale } from '@fastgpt/global/common/i18n/utils';
import { createServerTranslator } from '@fastgpt/service/common/i18n/server';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { getLangMapping, LANG_KEY } from '@fastgpt/web/i18n/utils';

type LinkErrorPageProps = {
  title: string;
  desc: string;
};

const parseAcceptLanguage = (header?: string) => {
  if (!header) return undefined;
  let best: { locale: NonNullable<ReturnType<typeof parseLocale>>; q: number } | undefined;
  for (const part of header.split(',')) {
    const [rawTag, ...params] = part.split(';');
    const matched = parseLocale(rawTag);
    if (!matched) continue;
    const qParam = params.find((param) => /^q\s*=/i.test(param.trim()));
    const q = qParam ? Number(qParam.split('=')[1]?.trim()) : 1;
    if (!Number.isFinite(q) || q <= 0 || q > 1) continue;
    if (!best || q > best.q) best = { locale: matched, q };
  }
  return best?.locale;
};

/** 服务端按路径语言、Cookie 与 Accept-Language 解析静态注册文案，避免在无存储沙箱 iframe 中依赖客户端初始化。 */
export const getServerSideProps: GetServerSideProps<LinkErrorPageProps> = async ({
  req,
  locale,
  defaultLocale
}) => {
  const explicitLocale = locale && locale !== defaultLocale ? locale : undefined;
  const lang = getLangMapping(
    explicitLocale ||
      req.cookies?.[LANG_KEY] ||
      parseAcceptLanguage(req.headers['accept-language']) ||
      locale ||
      ''
  );
  const { t } = await createServerTranslator({
    locale: lang,
    namespaces: ['common'],
    resourceLoaders: generatedLoaders
  });

  return {
    props: {
      title: t('common:error.link_invalid_or_expired_title'),
      desc: t('common:error.link_invalid_or_expired_desc')
    }
  };
};

/** S3 文件链接与沙盒预览链接失效/过期的独立公开提示页，零浏览器存储依赖。 */
const LinkErrorPage = ({ title, desc }: LinkErrorPageProps) => (
  <>
    <Head>
      <title>{title}</title>
      <meta name="robots" content="noindex, nofollow" />
    </Head>

    <main
      style={{
        minHeight: '100dvh',
        width: '100%',
        padding: '0 24px 6vh',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#FFFFFF',
        textAlign: 'center',
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
      }}
    >
      <div
        style={{
          width: 68,
          height: 68,
          borderRadius: 20,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'linear-gradient(180deg, #F2F6FF 0%, #E8F0FF 100%)',
          border: '1px solid rgba(51, 112, 255, 0.14)'
        }}
      >
        <svg
          width="34"
          height="34"
          viewBox="0 0 32 32"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <g
            transform="rotate(-45 16 16)"
            stroke="#3370FF"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M13.5 11.8H9.5A4.2 4.2 0 0 0 9.5 20.2H13.5" />
            <path d="M18.5 11.8H22.5A4.2 4.2 0 0 1 22.5 20.2H18.5" />
          </g>
          <g stroke="#85ADFF" strokeWidth="2.1" strokeLinecap="round">
            <path d="M12 8V10.5M8 12H10.5" />
            <path d="M20 21.5V24M21.5 20H24" />
          </g>
        </svg>
      </div>

      <h1
        style={{
          margin: '24px 0 0',
          fontSize: 22,
          fontWeight: 600,
          color: '#111824',
          lineHeight: '30px',
          letterSpacing: '-0.01em'
        }}
      >
        {title}
      </h1>

      <p
        style={{
          margin: '10px 0 0',
          maxWidth: 440,
          fontSize: 14,
          color: '#667085',
          lineHeight: '22px'
        }}
      >
        {desc}
      </p>
    </main>
  </>
);

export default LinkErrorPage;
