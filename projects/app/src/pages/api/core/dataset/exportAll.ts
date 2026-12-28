import {
  assertExportScope,
  createExportTicket,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import type { z } from 'zod';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import type { NextApiRequest, NextApiResponse } from 'next';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveReadableCollectionIds } from '@fastgpt/service/support/permission/collection/auth';
import {
  checkExportDatasetLimit,
  updateExportDatasetLimit
} from '@fastgpt/service/support/user/utils';
import { NextAPI } from '@/service/middleware/entry';
import {
  iterateExportableDatasetBackupRows,
  resolveExportableDatasetBackupSchema
} from '@/service/core/dataset/exportBackup';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { writeXlsx } from '@fastgpt/global/common/file/xlsx/write-xlsx';
import { getDatasetDataExternalIndexes } from '@fastgpt/global/core/dataset/data/utils';
import { getMultipartFileSizeLimitBytes } from '@fastgpt/service/common/file/multerCore';
import { setXlsxDownloadHeaders } from '@fastgpt/service/common/file/xlsx/response';
import { validateDatasetBackupFile } from '@fastgpt/service/worker/readFile/extension/xlsx';
import {
  assertMemberRateLimit,
  MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { addAuditLog, getI18nDatasetType } from '@fastgpt/service/support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ExportDatasetBodySchema } from '@fastgpt/global/openapi/core/dataset/api';
import { isDisableSuperAdmin } from '@fastgpt/service/support/permission/dataset/disableSuperAdmin';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);

const maxBackupDataRows = 50_000;

const ticket = createExportTicket({ path: exportPaths.exportAll, schema: ExportDatasetBodySchema });
async function authorize(req: NextApiRequest, datasetId: string) {
  // 凭证校验
  const { tmbId, dataset, isRoot, teamId } = await authDataset({
    req,
    authToken: true,
    datasetId,
    per: WritePermissionVal
  });
  // 资源范围以 dataset 归属为准：root 可以跨团队，用 header 的 teamId 会查不到数据。
  const datasetTeamId = String(dataset.teamId);
  const { resource } = getSystemInstanceConfig();

  // 目录不支持导出：其子知识库可能有独立权限，目录权限无法代表子知识库的读权限。
  if (dataset.type === DatasetTypeEnum.folder) {
    return Promise.reject(DatasetErrEnum.exportFolderNotSupported);
  }

  await checkExportDatasetLimit({
    teamId: datasetTeamId,
    limitMinutes: resource.exportDatasetLimitMinutes
  });

  return {
    scope: [teamId, tmbId, datasetTeamId],
    dataset,
    datasetTeamId,
    tmbId,
    isRoot,
    resource,
    teamId
  };
}
export const getDownloadTicket = ticket.sign(async (req: NextApiRequest) => {
  const { body } = parseApiInput({ req, bodySchema: ExportDatasetBodySchema });
  const { scope, dataset, teamId, tmbId } = await authorize(req, body.datasetId);
  await assertMemberRateLimit({
    policy: MemberRateLimitPolicy.ExportDataset,
    memberId: String(tmbId)
  });
  await addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.EXPORT_DATASET,
    resources: [buildDatasetAuditResource(dataset)],
    params: { datasetName: dataset.name, datasetType: getI18nDatasetType(dataset.type) }
  });
  return { scope, data: body };
});
async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
  {
    scope,
    data: { datasetId }
  }: { scope: string[]; data: z.output<typeof ExportDatasetBodySchema> }
) {
  const current = await authorize(req, datasetId);
  assertExportScope(scope, current.scope);
  const { dataset, datasetTeamId, tmbId, isRoot, resource } = current;
  // 文件级权限：只导出当前成员可读的 Collection；undefined 表示无需过滤（团队 owner /
  // 未启用 collection 权限）。
  // root 可读全部 Collection（与列表、collection 鉴权短路一致），这里返回的 isRoot 已按
  // 全局开关 DISABLE_APIDATASET_SUPER_ADMIN 折成有效值，开关开启时 root 仍必须走文件 ACL。
  // 该开关下团队 owner 也必须按文件 ACL 收敛，否则导出会成为绕过文件权限的旁路。
  const readableCollectionIds = isRoot
    ? undefined
    : await resolveReadableCollectionIds({
        teamId: datasetTeamId,
        datasetIds: [String(dataset._id)],
        tmbId: String(tmbId),
        ignoreTeamOwner: isDisableSuperAdmin(dataset.apiDatasetServer)
      });

  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const readableIds = readableCollectionIds?.map(String);
  // 全库导出可跳过文件 ACL，仍需排除后台清理中的集合；ACL、清理态与音视频过滤均在备份读取层按有界批次执行。
  const deletingCollectionIds = await collectionRepo.listDeletingIds({
    teamId: datasetTeamId,
    datasetId: String(dataset._id)
  });

  const controller = new AbortController();
  const { signal } = controller;
  const onClose = () => {
    if (!res.writableFinished) controller.abort(new Error('XLSX download connection closed'));
  };
  res.once('close', onClose);
  if (res.destroyed) onClose();
  let directory: string | undefined;

  try {
    signal.throwIfAborted();
    const exportReadParams = {
      teamId: datasetTeamId,
      datasetId: String(dataset._id),
      readableCollectionIds: readableIds,
      deletingCollectionIds,
      maxRows: maxBackupDataRows,
      useReadReplica: true
    };
    const exportSchema = await resolveExportableDatasetBackupSchema({
      ...exportReadParams,
      signal
    });

    const indexCount = exportSchema.maxIndexCount;
    const hasMetadata = exportSchema.hasMetadata;
    const headers = [
      'q',
      'a',
      ...Array.from({ length: indexCount }, () => 'index'),
      ...(hasMetadata ? ['metadata'] : [])
    ];

    async function* rows(rowSignal: AbortSignal) {
      yield headers;
      const iterator = iterateExportableDatasetBackupRows({
        ...exportReadParams,
        signal: rowSignal
      });
      for await (const doc of iterator) {
        const indexes = getDatasetDataExternalIndexes(doc.indexes);
        const metadata = doc.metadata ? JSON.stringify(doc.metadata) : '';
        // 两次查询之间若新增了表头无法容纳的内容，应终止下载，避免成功导出丢字段。
        if (indexes.length > indexCount || (metadata && !hasMetadata)) {
          throw new Error('Dataset backup columns changed during export');
        }
        yield [
          doc.q ?? '',
          doc.a ?? '',
          ...Array.from({ length: indexCount }, (_, index) => indexes[index]?.text ?? ''),
          ...(hasMetadata ? [metadata] : [])
        ];
      }
    }

    signal.throwIfAborted();
    // 先生成并预检同一个备份，再发送响应头。这样即使数据在导出期间更新，校验与下载仍使用同一份文件。
    directory = await mkdtemp(join(tmpdir(), 'fastgpt-dataset-backup-'));
    const filePath = join(directory, 'backup.xlsx');
    const uploadLimit = getMultipartFileSizeLimitBytes(resource.uploadFileMaxSize);
    let fileSizeBytes = 0;
    const file = await open(filePath, 'wx', 0o600);
    try {
      const destination = new Writable({
        write(chunk: Buffer, _encoding, done) {
          fileSizeBytes += chunk.length;
          // multipart 达到文件上限时即拒绝。
          if (fileSizeBytes >= uploadLimit) {
            return done(
              new RangeError(`XLSX backup reaches the upload limit of ${uploadLimit} bytes`)
            );
          }
          void file.writeFile(chunk).then(() => done(), done);
        }
      });
      await updateExportDatasetLimit(datasetTeamId);
      await writeXlsx({
        destination,
        sheets: [{ name: 'Dataset', rows, omitEmptyCells: true }],
        signal
      });
    } finally {
      await file.close();
    }

    signal.throwIfAborted();
    await validateDatasetBackupFile({ filePath, sizeBytes: fileSizeBytes, signal });
    signal.throwIfAborted();
    setXlsxDownloadHeaders(res, `${dataset.name}.xlsx`);
    res.setHeader('Content-Length', fileSizeBytes);
    await pipeline(createReadStream(filePath), res, { signal });
  } catch (error) {
    if (error instanceof RangeError) {
      throw new UserConfigError(error.message, i18nT('dataset:backup_export_limit_exceeded'), {
        cause: error
      });
    }
    throw error;
  } finally {
    res.off('close', onClose);
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        logger.warn('Failed to remove temporary dataset backup', { datasetId, directory, error });
      });
    }
  }
}

export default NextAPI(ticket.download(handler), nativeDownloadOptions);

export const config = {
  api: {
    responseLimit: '100mb'
  }
};
