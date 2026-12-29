import type { ServerResponse } from 'node:http';
import { XLSX_CONTENT_TYPE } from '@fastgpt/global/common/file/constants';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { writeXlsx, type Worksheet } from '@fastgpt/global/common/file/xlsx/write-xlsx';

/** 为已就绪的 XLSX 下载设置附件响应头。 */
export function setXlsxDownloadHeaders(res: ServerResponse, filename: string): void {
  if (res.destroyed) throw new Error('XLSX download connection closed');
  res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
  res.setHeader('Content-Disposition', getContentDisposition({ filename, type: 'attachment' }));
}

/** 通过现有下载响应发送单工作表 XLSX。 */
export async function writeXlsxResponse({
  res,
  filename,
  sheet
}: {
  res: ServerResponse;
  filename: string;
  sheet: Worksheet;
}): Promise<void> {
  setXlsxDownloadHeaders(res, filename);
  await writeXlsx({ sheets: [sheet], destination: res });
}

/** 优先按导出游标读。仓储尚未提供该能力时沿用有界列表分页，全部支持游标后移除偏移分支。 */
export async function* iterateExportPages<T>({
  byCursor,
  byOffset,
  pageSize,
  checkConnection
}: {
  byCursor?: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>;
  byOffset: (offset: number, limit: number) => Promise<{ items: T[]; total: number }>;
  pageSize: number;
  checkConnection: () => void;
}) {
  if (byCursor) {
    let cursor: string | undefined;
    do {
      checkConnection();
      const page = await byCursor(cursor);
      yield page.items;
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return;
  }

  // 仓储可能过滤损坏行，偏移量按实际查询窗口推进，避免重读或在空页提前结束。
  for (let offset = 0; ; offset += pageSize) {
    checkConnection();
    const { items, total } = await byOffset(offset, pageSize);
    yield items;
    if (offset + pageSize >= total) return;
  }
}
