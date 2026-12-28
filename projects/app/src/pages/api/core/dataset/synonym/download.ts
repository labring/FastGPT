import {
  assertExportScope,
  createExportTicket,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import type { z } from 'zod';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import { DownloadDatasetSynonymBodySchema } from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService
} from '@fastgpt/service/core/dataset/synonym/service';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { writeXlsxResponse } from '@fastgpt/service/common/file/xlsx/response';
import { getSynonymExportRows } from '@fastgpt/service/core/dataset/synonym/utils';

import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { XLSX_MAX_COLUMNS } from '@fastgpt/global/common/file/xlsx/workbook';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
const ticket = createExportTicket({
  path: exportPaths.synonym,
  schema: DownloadDatasetSynonymBodySchema
});
async function authorize(req: ApiRequestProps, id: string) {
  assertDatasetSynonymEnabled();
  const config = await datasetSynonymService.getConfigById({ id, useReadReplica: false });
  if (!config?.enabled) throw new Error('同义词配置不存在');
  const { teamId, tmbId } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: config.datasetId,
    per: ReadPermissionVal
  });
  if (config.teamId !== teamId) throw new Error('无权下载该同义词文件');

  return { scope: [teamId, tmbId, config.datasetId, String(config.version)], config, teamId };
}
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  const { body } = parseApiInput({ req, bodySchema: DownloadDatasetSynonymBodySchema });
  const { scope } = await authorize(req, body.id);
  return { scope, data: body };
});
async function handler(
  req: ApiRequestProps,
  res: NextApiResponse,
  {
    scope,
    data: { id }
  }: { scope: string[]; data: z.output<typeof DownloadDatasetSynonymBodySchema> }
) {
  const current = await authorize(req, id);
  assertExportScope(scope, current.scope);
  const { config, teamId } = current;
  const repo = injectRepo(DatasetSynonymMappingRepoToken);
  if (!repo.findExportPage) throw new Error('Synonym export pagination unavailable');
  const findExportPage = repo.findExportPage;
  function checkConnection(signal?: AbortSignal) {
    if (res.destroyed) throw new Error('Download closed');
    signal?.throwIfAborted();
  }
  async function* pages(signal?: AbortSignal) {
    let cursor: string | undefined;
    do {
      checkConnection(signal);
      const page = await findExportPage({
        teamId,
        datasetId: config.datasetId,
        fileVersion: config.version,
        cursor
      });
      cursor = page.nextCursor;
      yield page.items;
    } while (cursor !== undefined);
    checkConnection(signal);
    const latest = await datasetSynonymService.getConfigById({ id, useReadReplica: false });
    if (
      !latest?.enabled ||
      latest.version !== config.version ||
      latest.datasetId !== config.datasetId ||
      latest.teamId !== teamId
    )
      throw DatasetErrEnum.archiveInvalidTicket;
  }
  // 先按同一版本计算最宽行，保留原词表的动态表头和超宽拆行规则。
  let width = 1;
  let count = 0;
  for await (const items of pages()) {
    count += items.length;
    for (const item of items)
      width = Math.max(width, Math.min(XLSX_MAX_COLUMNS - 1, item.synonymTerms.length));
  }
  if (!count) throw DatasetErrEnum.archiveInvalidTicket;
  async function* rows(signal: AbortSignal) {
    yield* getSynonymExportRows([], width);
    let written = 0;
    for await (const items of pages(signal)) {
      written += items.length;
      yield* getSynonymExportRows(items, 0);
    }
    if (written !== count) throw DatasetErrEnum.archiveInvalidTicket;
  }
  const baseName = (config.fileName ?? 'synonyms').replace(/\.(xlsx?|csv)$/i, '');
  await writeXlsxResponse({
    res,
    filename: `${baseName}.xlsx`,
    sheet: { name: 'Synonyms', rows }
  });
}

export const config = { api: { responseLimit: false } };
export default NextAPI(ticket.download(handler), nativeDownloadOptions);
