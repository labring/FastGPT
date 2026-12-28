import { useEffect, useRef } from 'react';
import pLimit from 'p-limit';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import {
  DownloadTicketSchema,
  exportPaths,
  type ExportPath
} from '@fastgpt/global/openapi/download';
import { fetchApiResponse } from './utils';

type Submission = {
  isCurrent?: () => boolean;
  pending?: Promise<void>;
  detach?: () => void;
};

function removeDownloadFrame(frame: HTMLIFrameElement, owner: Submission) {
  owner.detach?.();
  frame.remove();
}

type Options = { key?: string; isCurrent?: () => boolean; onLateError?: (error: Error) => void };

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
  return (
    body: Record<string, unknown> = {},
    { key = '', isCurrent, onLateError }: Options = {}
  ) => {
    const active = owners.current.get(key);
    if (active?.pending && (active.isCurrent?.() ?? true)) return active.pending;
    active?.detach?.();
    const id: Submission = { isCurrent };
    owners.current.set(key, id);
    const current = () => owners.current.get(key) === id && (isCurrent?.() ?? true);
    const run = async () => {
      if (!current()) return;
      let ticket: string;
      try {
        const response = await fetchApiResponse({
          url: '/api' + path + '/getDownloadTicket',
          body
        });
        const result = await response.json();
        const parsed = DownloadTicketSchema.safeParse(result.data);
        if (!parsed.success)
          throw new Error(getErrorMessage(result, t('dataset:archive.download_failed')));
        ticket = parsed.data.ticket;
      } catch (error) {
        if (!current()) return;
        owners.current.delete(key);
        throw error;
      }
      if (!current()) return;
      // 附件响应不会触发 load。短暂等待可读的 JSON 错误，继续保留 iframe 接收长下载。
      await new Promise<void>((resolve, reject) => {
        const iframe = document.createElement('iframe');
        iframe.hidden = true;
        iframe.referrerPolicy = 'no-referrer';
        let handedOff = false;
        const fallback = t('dataset:archive.download_failed');
        const handoff = setTimeout(() => {
          handedOff = true;
          if (current()) toast({ status: 'success', title: t('common:download_started') });
          resolve();
        }, 3000);
        // 页面退出只释放回调，移除进行中的 iframe 会取消浏览器下载。
        const expiry = setTimeout(removeDownloadFrame, 24 * 60 * 60 * 1000, iframe, id);
        const detach = () => {
          clearTimeout(handoff);
          iframe.onload = null;
          iframe.onerror = null;
          delete id.detach;
          delete id.isCurrent;
          if (owners.current.get(key) === id) owners.current.delete(key);
        };
        id.detach = () => {
          detach();
          resolve();
        };
        const fail = (error: Error) => {
          const notify = current();
          detach();
          clearTimeout(expiry);
          iframe.remove();
          if (!notify) {
            resolve();
            return;
          }
          if (!handedOff) {
            reject(error);
            return;
          }
          if (onLateError) onLateError(error);
          else toast({ status: 'error', title: error.message });
        };
        iframe.onerror = () => fail(new Error(fallback));
        iframe.onload = () => {
          try {
            const text = iframe.contentDocument?.body?.textContent?.trim();
            if (!text) return;
            const error: unknown = JSON.parse(text);
            fail(new Error(getErrorMessage(error, fallback)));
          } catch {
            fail(new Error(fallback));
          }
        };
        iframe.src = getWebReqUrl('/api' + path) + '?ticket=' + encodeURIComponent(ticket);
        document.body.appendChild(iframe);
      });
    };
    // 目录多选时，旧会话排队的请求在 run 开头退出，新会话可独立交接两份。
    const limit =
      path === exportPaths.sandbox && key ? (directoryLimit.current ??= pLimit(2)) : null;
    const pending = limit ? limit(run) : run();
    id.pending = pending.finally(() => {
      delete id.pending;
      if (!id.detach && owners.current.get(key) === id) owners.current.delete(key);
    });
    return id.pending;
  };
}
