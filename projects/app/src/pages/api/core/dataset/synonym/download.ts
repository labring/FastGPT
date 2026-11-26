import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { NextAPI } from '@/service/middleware/entry';
import { DownloadDatasetSynonymQuerySchema } from '@fastgpt/global/openapi/core/dataset/synonym/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService
} from '@fastgpt/service/core/dataset/synonym/service';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { writeXlsxResponse } from '@fastgpt/service/common/file/xlsx/response';
import { getSynonymExportRows } from '@fastgpt/service/core/dataset/synonym/utils';

async function handler(req: ApiRequestProps, res: NextApiResponse) {
  assertDatasetSynonymEnabled();

  const { id } = parseApiInput({ req, querySchema: DownloadDatasetSynonymQuerySchema }).query;
  const config = await datasetSynonymService.getConfigById({ id });
  if (!config?.enabled) throw new Error('同义词配置不存在');
  const { teamId } = await authDataset({
    req,
    authToken: true,
    authApiKey: true,
    datasetId: config.datasetId,
    per: ReadPermissionVal
  });
  if (config.teamId !== teamId) throw new Error('无权下载该同义词文件');

  const mappings = await datasetSynonymService.getMappings({
    teamId,
    datasetId: config.datasetId,
    fileVersion: config.version
  });
  const baseName = (config.fileName ?? 'synonyms').replace(/\.(xlsx?|csv)$/i, '');
  await writeXlsxResponse({
    res,
    filename: `${baseName}.xlsx`,
    sheet: { name: 'Synonyms', rows: () => getSynonymExportRows(mappings) }
  });
}

export const config = { api: { responseLimit: false } };
export default NextAPI(handler);
