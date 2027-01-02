import {
  assertExportScope,
  createExportTicket,
  type ExportDownloadContext,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import {
  DownloadDatasetSynonymBodySchema,
  type DownloadDatasetSynonymBody
} from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService
} from '@fastgpt/service/core/dataset/synonym/service';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { iterateExportPages, writeXlsxResponse } from '@fastgpt/service/common/file/xlsx/response';
import { getSynonymExportRows } from '@fastgpt/service/core/dataset/synonym/utils';

import { injectRepo } from '@fastgpt/dal/db/container';
import { MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { XLSX_MAX_COLUMNS } from '@fastgpt/global/common/file/xlsx/workbook';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
const ticket = createExportTicket({
  path: exportPaths.synonym,
  schema: DownloadDatasetSynonymBodySchema
});
async function authorize(req: ApiRequestProps, id: string) {
  assertDatasetSynonymEnabled();
  const { teamId: authTeamId } = await authCert({
    req,
    authToken: true,
    authApiKey: true
  });
  const config = await datasetSynonymService.getConfigById({ id, useReadReplica: false });
  // 跨团队配置与不存在/未启用统一返回 404，避免在权限校验前泄露其他团队配置存在性。
  if (!config?.enabled || config.teamId !== authTeamId) {
    throw new ApiHttpError(404, '同义词配置不存在');
  }
  const { teamId, tmbId } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: config.datasetId,
    per: ReadPermissionVal
  });
  if (config.teamId !== teamId) throw new ApiHttpError(404, '同义词配置不存在');

  return { scope: [teamId, tmbId, config.datasetId, String(config.version)], config, teamId };
}
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  assertDatasetSynonymEnabled();
  const { body } = parseApiInput({ req, bodySchema: DownloadDatasetSynonymBodySchema });
  const { scope } = await authorize(req, body.id);
  return { scope, data: body };
});
async function handler({
  req,
  res,
  scope,
  data: { id }
}: ExportDownloadContext<ApiRequestProps, NextApiResponse, DownloadDatasetSynonymBody>) {
  const current = await authorize(req, id);
  assertExportScope(scope, current.scope);
  const { config, teamId } = current;
  const repo = injectRepo(DatasetSynonymMappingRepoToken);
  const filter = { teamId, datasetId: config.datasetId, fileVersion: config.version };
  const findExportPage = repo.findExportPage;
  function checkConnection(signal?: AbortSignal) {
    if (res.destroyed) throw new Error('Download closed');
    signal?.throwIfAborted();
  }
  async function* pages(signal?: AbortSignal) {
    yield* iterateExportPages({
      byCursor: findExportPage && ((cursor) => findExportPage({ ...filter, cursor })),
      byOffset: async (offset, limit) => {
        const { list, total } = await repo.searchPage({ ...filter, offset, limit });
        return { items: list, total };
      },
      pageSize: MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
      checkConnection: () => checkConnection(signal)
    });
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
