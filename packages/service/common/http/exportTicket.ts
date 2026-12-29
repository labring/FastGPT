import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  asRedisLogicalKey,
  redisCacheAdapter,
  type RedisCacheAdapter
} from '@fastgpt/dal/redis/adapter';
import type { ExportPath } from '@fastgpt/global/openapi/download';
import {
  BatchDownloadDatasetCollectionsQuerySchema,
  GetDownloadTicketDatasetCollectionsResponseSchema
} from '@fastgpt/global/openapi/core/dataset/collection/batchDownloadApi';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import type { NodeApiRequest, NodeApiResponse } from '../../types/http';
import { readRequestSessionCredentials } from '../../support/user/session/http';
import { parseApiInput } from '../zod/requestParseError';
import { ApiHttpError } from './apiError';

const ttlMs = 60_000;
const maxBytes = 8 * 1024 * 1024;
export const nativeDownloadOptions = { csrf: false, redactQueryParams: ['ticket'] };

export function assertExportScope(expected: string[], current: string[]) {
  if (expected.length !== current.length || expected.some((value, i) => value !== current[i]))
    throw DatasetErrEnum.archiveInvalidTicket;
}

/** 凭证仅参与摘要，不入库。匿名外链没有登录凭证，由业务复核已验证的分享、访客与会话。 */
function ticketKey({
  req,
  path,
  ticket
}: {
  req: NodeApiRequest;
  path: ExportPath;
  ticket: string;
}) {
  const { channel, accessToken } = readRequestSessionCredentials(req);
  const digest = createHash('sha256')
    .update(JSON.stringify([path, channel, accessToken, req.headers?.authorization, ticket]))
    .digest('hex');
  return asRedisLogicalKey('export:ticket:' + digest);
}

type ExportPayload<Data> = { scope: string[]; data: Data };

export type ExportDownloadContext<
  Request extends NodeApiRequest,
  Response extends NodeApiResponse,
  Data
> = ExportPayload<Data> & {
  req: Request;
  res: Response;
  consume: () => Promise<void>;
};

/** 路由显式提供有界快照及实时复核。原文件归档保留独立的键空间和租约语义。 */
export function createExportTicket<T extends z.ZodType>({
  path,
  schema,
  redis = redisCacheAdapter
}: {
  path: ExportPath;
  schema: T;
  redis?: Pick<RedisCacheAdapter, 'set' | 'getAndDelete' | 'get'>;
}) {
  const envelope = z.object({
    path: z.literal(path),
    scope: z.array(z.string().min(1)).min(1),
    data: z.unknown()
  });
  return {
    sign<Request extends NodeApiRequest>(
      prepare: (req: Request) => Promise<ExportPayload<z.input<T>>>
    ) {
      return async (req: Request) => {
        if (req.method !== 'POST') throw new ApiHttpError(405, 'Method not allowed');
        const payload = await prepare(req);
        const value = JSON.stringify(
          envelope.parse({ ...payload, path, data: schema.parse(payload.data) })
        );
        if (Buffer.byteLength(value) > maxBytes) throw DatasetErrEnum.archiveLimitExceeded;
        const ticket = randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + ttlMs).toISOString();
        await redis.set({ key: ticketKey({ req, path, ticket }), value, ttlMs });
        return GetDownloadTicketDatasetCollectionsResponseSchema.parse({ ticket, expiresAt });
      };
    },
    download<Request extends NodeApiRequest, Response extends NodeApiResponse>(
      write: (context: ExportDownloadContext<Request, Response, z.output<T>>) => Promise<void>,
      reserveBeforeConsume = false
    ) {
      return async (req: Request, res: Response) => {
        if (req.method !== 'GET') throw new ApiHttpError(405, 'Method not allowed');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const { ticket } = parseApiInput({
          req,
          querySchema: BatchDownloadDatasetCollectionsQuerySchema
        }).query;
        const key = ticketKey({ req, path, ticket });
        const value = reserveBeforeConsume ? await redis.get(key) : await redis.getAndDelete(key);
        if (!value || Buffer.byteLength(value) > maxBytes)
          throw DatasetErrEnum.archiveInvalidTicket;
        // 损坏的 Redis 值不应通过 JSON 解析异常或 Zod issue 回显给客户端或日志。
        let payload: ExportPayload<z.output<T>>;
        try {
          const stored = envelope.parse(JSON.parse(value));
          payload = { scope: stored.scope, data: schema.parse(stored.data) };
        } catch {
          throw DatasetErrEnum.archiveInvalidTicket;
        }
        if (res.destroyed) return;
        try {
          await write({
            req,
            res,
            ...payload,
            consume: async () => {
              if ((await redis.getAndDelete(key)) !== value)
                throw DatasetErrEnum.archiveInvalidTicket;
            }
          });
        } catch (error) {
          if (!res.headersSent && !res.destroyed) {
            for (const header of ['Content-Disposition', 'Content-Length', 'Content-Type'])
              res.removeHeader(header);
          }
          throw error;
        }
      };
    }
  };
}
