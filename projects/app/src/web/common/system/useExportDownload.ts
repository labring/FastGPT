import { useEffect, useRef } from 'react';
import pLimit from 'p-limit';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import { exportPaths, type ExportPath } from '@fastgpt/global/openapi/download';
import { GetDownloadTicketDatasetCollectionsResponseSchema } from '@fastgpt/global/openapi/core/dataset/collection/batchDownloadApi';
import { fetchApiResponse } from './utils';

type Submission = {
  isCurrent?: () => boolean;
  pending?: Promise<void>;
  detach?: () => void;
};

type Options = {
  key?: string;
  isCurrent?: () => boolean;
  onError?: (error: unknown) => void;
};

/**
 * 附件不会触发下载 iframe 的 load。外层文档等待子框架导航结束才触发 load，
 * 此时附件已交给浏览器（子框架仍是 about:blank），同源 JSON 错误则可直接读取。
 */
function startDownload({
  url,
  fallback,
  owner
}: {
  url: string;
  fallback: string;
  owner: Submission;
}) {
  const target = document.createElement('iframe');
  target.referrerPolicy = 'no-referrer';
  target.src = url;
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.referrerPolicy = 'no-referrer';
  frame.srcdoc = target.outerHTML;

  return new Promise<void>((resolve, reject) => {
    // 切页只释放调用方的等待，浏览器仍需接收该请求的附件。
    owner.detach = resolve;
    const cleanup = () => {
      clearTimeout(expiry);
      frame.onload = null;
      frame.onerror = null;
      frame.remove();
    };
    const fail = () => {
      cleanup();
      reject(new Error(fallback));
    };
    // 仅回收没有收到导航事件的孤立请求，超时不视作附件已开始。
    const expiry = setTimeout(fail, 24 * 60 * 60 * 1000);
    frame.onerror = fail;
    frame.onload = () => {
      try {
        const container = frame.contentDocument;
        const child = container?.querySelector('iframe');
        if (!child && container?.URL === 'about:blank') return;
        if (!child) return fail();
        const doc = child.contentDocument;
        const text = doc?.body?.textContent?.trim();
        if (doc?.URL === 'about:blank' && !text) {
          resolve();
        } else {
          const error: unknown = text ? JSON.parse(text) : undefined;
          reject(new Error(getErrorMessage(error, fallback)));
        }
        cleanup();
      } catch {
        fail();
      }
    };
    document.body.appendChild(frame);
  });
}

/** 每个挂载点拥有自己的在途请求。目录多选按路径独立交接，页面退出后不再发起新下载。 */
export function useExportDownload(path: ExportPath, scope?: string) {
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const owners = useRef(new Map<string, Submission>());
  const directoryLimit = useRef<ReturnType<typeof pLimit> | null>(null);
  useEffect(
    () => () => {
      for (const owner of owners.current.values()) owner.detach?.();
      owners.current.clear();
      directoryLimit.current = null;
    },
    [path, scope]
  );
  return (body: Record<string, unknown> = {}, { key = '', isCurrent, onError }: Options = {}) => {
    const active = owners.current.get(key);
    if (active?.pending && (active.isCurrent?.() ?? true)) return active.pending;
    active?.detach?.();
    const id: Submission = { isCurrent };
    owners.current.set(key, id);
    const current = () => owners.current.get(key) === id && (isCurrent?.() ?? true);
    const run = async () => {
      if (!current()) return;
      try {
        const response = await fetchApiResponse({
          url: '/api' + path + '/getDownloadTicket',
          body
        });
        const result: unknown = await response.json();
        const parsed = GetDownloadTicketDatasetCollectionsResponseSchema.safeParse(
          result && typeof result === 'object' && 'data' in result ? result.data : undefined
        );
        if (!parsed.success)
          throw new Error(getErrorMessage(result, t('dataset:archive.download_failed')));
        if (!current()) return;
        const url =
          getWebReqUrl('/api' + path) + '?ticket=' + encodeURIComponent(parsed.data.ticket);
        await startDownload({ url, fallback: t('dataset:archive.download_failed'), owner: id });
        if (current()) toast({ status: 'success', title: t('common:download_started') });
      } catch (error) {
        if (!current()) return;
        if (!onError) throw error;
        // 同一目录可能被多次选中，仅让发起请求的那次操作提示错误。
        onError(error);
      }
    };
    // 目录多选时，旧会话排队的请求在 run 开头退出，新会话可独立交接两份。
    const limit =
      path === exportPaths.sandbox && key ? (directoryLimit.current ??= pLimit(2)) : null;
    const pending = limit ? limit(run) : run();
    id.pending = pending.finally(() => {
      if (owners.current.get(key) === id) owners.current.delete(key);
    });
    return id.pending;
  };
}
