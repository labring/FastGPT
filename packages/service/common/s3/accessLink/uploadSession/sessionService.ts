import { injectRepo } from '@fastgpt/dal/db/container';
import { S3UploadSessionRepoToken } from '@fastgpt/dal/db/repos/s3UploadSession/repo';
import type {
  CreateS3UploadSessionWriteInput,
  MarkMultipartAbortedWriteInput,
  MarkMultipartCompletedWriteInput,
  MarkMultipartCompleteFailedWriteInput,
  MarkMultipartCompletingWriteInput,
  MarkS3UploadSessionUsedWriteInput,
  RevokeS3UploadSessionWriteInput,
  S3UploadSessionDomainDTO,
  S3UploadSessionRepository
} from '@fastgpt/dal/db/repos/s3UploadSession/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type S3UploadSessionServiceDeps = {
  s3UploadSessionRepo?: S3UploadSessionRepository;
};

/** S3 上传会话领域服务，封装仓储注入与 Multipart 上传会话状态流转。 */
export class S3UploadSessionService {
  private readonly s3UploadSessionRepo: S3UploadSessionRepository;

  constructor(deps: S3UploadSessionServiceDeps = {}) {
    this.s3UploadSessionRepo = deps.s3UploadSessionRepo ?? injectRepo(S3UploadSessionRepoToken);
  }

  /** 创建上传会话记录。 */
  async create({
    data,
    tx
  }: {
    data: CreateS3UploadSessionWriteInput;
    tx?: DbSession;
  }): Promise<S3UploadSessionDomainDTO> {
    return this.s3UploadSessionRepo.create({ data, tx });
  }

  /** 按 `tokenHash` 查询上传会话。 */
  async findByTokenHash({
    tokenHash,
    tx,
    useReadReplica
  }: {
    tokenHash: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<S3UploadSessionDomainDTO | null> {
    return this.s3UploadSessionRepo.findByTokenHash({ tokenHash, tx, useReadReplica });
  }

  /** 标记上传会话已使用。 */
  async markUsed(params: MarkS3UploadSessionUsedWriteInput & { tx?: DbSession }): Promise<boolean> {
    return this.s3UploadSessionRepo.markUsed(params);
  }

  /** 原子占用 Multipart 完成权并由数据库服务端时钟写入 `completingAt`（未传 `leaseMs` 时仅匹配 `active`，传入时抢占过期或缺失 `completingAt` 的租约）。 */
  async markMultipartCompleting(
    params: MarkMultipartCompletingWriteInput & { tx?: DbSession }
  ): Promise<string | null> {
    return this.s3UploadSessionRepo.markMultipartCompleting(params);
  }

  /** 按 `completionAttemptId` fencing token 将 `completing` 会话原子标记为 `completed`。 */
  async markMultipartCompleted(
    params: MarkMultipartCompletedWriteInput & { tx?: DbSession }
  ): Promise<boolean> {
    return this.s3UploadSessionRepo.markMultipartCompleted(params);
  }

  /** 按 `completionAttemptId` fencing token 将完成失败的 `completing` 会话原子标记为 `aborted`。 */
  async markMultipartCompleteFailed(
    params: MarkMultipartCompleteFailedWriteInput & { tx?: DbSession }
  ): Promise<boolean> {
    return this.s3UploadSessionRepo.markMultipartCompleteFailed(params);
  }

  /** 将 `active` 状态的 Multipart 会话原子标记为 `aborted`。 */
  async markMultipartAborted(
    params: MarkMultipartAbortedWriteInput & { tx?: DbSession }
  ): Promise<boolean> {
    return this.s3UploadSessionRepo.markMultipartAborted(params);
  }

  /** 吊销指定 `tokenHash` 的上传会话。 */
  async revoke(params: RevokeS3UploadSessionWriteInput & { tx?: DbSession }): Promise<boolean> {
    return this.s3UploadSessionRepo.revoke(params);
  }
}

export const s3UploadSessionService = new S3UploadSessionService();
