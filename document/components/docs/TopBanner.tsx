'use client';

import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { ArrowRight, Bell, X } from 'lucide-react';
import {
  dismissTopBanner,
  getTopBannerDismissedServerSnapshot,
  getTopBannerDismissedSnapshot,
  subscribeTopBannerDismissal
} from '@/lib/top-banner-dismissal';

type TopBannerProps = {
  lang: string;
};

/**
 * Renders the dismissible Sealos Desktop launch banner for Chinese docs and syncs `--fd-banner-height`.
 */
export default function TopBanner({ lang }: TopBannerProps) {
  const ref = useRef<HTMLElement>(null);
  const dismissed = useSyncExternalStore(
    subscribeTopBannerDismissal,
    getTopBannerDismissedSnapshot,
    getTopBannerDismissedServerSnapshot
  );
  const visible = lang === 'zh-CN' && !dismissed;

  useLayoutEffect(() => {
    const element = ref.current;
    if (!visible || element === null) {
      document.documentElement.style.removeProperty('--fd-banner-height');
      return;
    }

    const updateHeight = () => {
      document.documentElement.style.setProperty(
        '--fd-banner-height',
        `${Math.ceil(element.getBoundingClientRect().height)}px`
      );
    };

    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);

    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--fd-banner-height');
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <aside
      ref={ref}
      data-top-banner="true"
      aria-label="Sealos Desktop 正式上线"
      className="sticky top-0 z-40 border-b border-fd-border/60 bg-fd-background/95 px-2 py-1 backdrop-blur-md md:px-6 md:py-2"
    >
      <style>
        {
          ":root:not([data-top-banner-dismissed='true']) { --fd-banner-height: 56px; } @media (min-width: 768px) { :root:not([data-top-banner-dismissed='true']) { --fd-banner-height: 76px; } }"
        }
      </style>
      <div className="mx-auto flex w-full items-center justify-between gap-2 rounded-[12px] border border-[#DCE6F7] bg-[linear-gradient(90deg,#F4F6FF_0%,#F8FAFF_45%,#EAF3FF_100%)] pl-2.5 pr-1.5 py-1.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] sm:px-2.5 md:gap-3 md:rounded-[14px] md:px-5 md:py-3 dark:border-[#1E3A5F]/70 dark:bg-[linear-gradient(90deg,#0F172A_0%,#111C35_45%,#0F213E_100%)] dark:shadow-[0_1px_2px_rgba(0,0,0,0.4)]">
        <div className="flex min-w-0 items-center gap-2 md:gap-3.5">
          <div className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-white text-[#0066FF] shadow-[0_1px_3px_rgba(15,23,42,0.06)] sm:flex md:h-10 md:w-10 md:rounded-[10px] dark:border dark:border-blue-400/20 dark:bg-blue-500/15 dark:text-[#60A5FA] dark:shadow-none">
            <Bell size={18} strokeWidth={2} aria-hidden="true" />
          </div>
          <div className="flex min-w-0 flex-col gap-0.5 text-left">
            <p className="truncate text-[12px] font-semibold leading-[17px] text-[#0066FF] sm:text-[13px] sm:leading-[18px] md:text-[15px] md:leading-[20px] dark:text-[#60A5FA]">
              Sealos Desktop 正式上线
              <span className="md:hidden"> · ¥10 首登礼</span>
            </p>
            <p className="hidden text-[13px] leading-[18px] text-[#64748B] md:block dark:text-slate-300">
              Agent 一句话上线本地代码，现在下载登录，即可领取{' '}
              <span className="font-medium text-[#0066FF] dark:text-[#60A5FA]">¥10 首登礼</span>
              ，快来体验！
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5 md:gap-2">
          <a
            href="https://sealos.cn/downloads?utm_source=fastgpt_docs&utm_medium=referral&utm_campaign=sealos_desktop_launch&utm_content=top_banner"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="查看完整详情：Sealos Desktop"
            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-[8px] bg-white px-2.5 py-1 text-[12px] font-medium text-[#0F172A] shadow-[0_1px_2px_rgba(15,23,42,0.06)] transition-colors hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0066FF] md:min-h-0 md:gap-1.5 md:rounded-[10px] md:px-4 md:py-2 md:text-[13px] dark:border dark:border-white/15 dark:bg-white/10 dark:text-slate-100 dark:shadow-none dark:hover:bg-white/15 dark:focus-visible:outline-[#60A5FA]"
          >
            <span className="md:hidden">查看</span>
            <span className="hidden md:inline">查看完整详情</span>
            <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
          </a>
          <button
            type="button"
            onClick={() => dismissTopBanner()}
            aria-label="关闭公告"
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-[#64748B] transition-colors hover:bg-white/80 hover:text-[#0F172A] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0066FF] md:h-9 md:w-9 md:rounded-[10px] dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100 dark:focus-visible:outline-[#60A5FA]"
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  );
}
