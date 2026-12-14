import type { S3DownloadAliasStore, S3UploadSessionStore } from './stores';

export type S3AccessLinkClock = () => Date;

export type S3AccessLinkIdGenerator = {
  aliasId: () => string;
  uploadToken: () => string;
  multipartCompletionAttemptId: () => string;
};

export type S3AccessLinkRoutes = {
  buildDownloadUrl: (signedAlias: string) => string;
  buildUploadUrl: (token: string) => string;
};

export type S3AccessLinkStores = {
  downloadAlias: S3DownloadAliasStore;
  uploadSession: S3UploadSessionStore;
};

export type S3UploadConstraints = {
  defaultContentType: string;
  allowedExtensions?: string[];
};

export type S3UploadExtensionRule = {
  extension: string;
  source?: 'builtin' | 'custom';
  verification?: 'content' | 'text' | 'opaque';
};

export type S3UploadPolicy = S3UploadConstraints & {
  extensionRules?: S3UploadExtensionRule[];
  allowedMimeTypes?: string[];
  fallbackExtension?: string;
  allowMissingExtension?: boolean;
  allowAnyFileType?: boolean;
  textFallbackExtension?: string;
};

export type S3UploadFileHint = {
  filename: string;
  contentType?: string;
  declaredExtension?: string;
  declaredFilename?: string;
  source?: 'local-file' | 'remote-url' | 'server-generated';
  size?: number;
};

export type S3MultipartUploadSession = {
  uploadId: string;
  partSize: number;
  totalSize: number;
  status: 'active' | 'completing' | 'completed' | 'aborted';
  /** 当前 completion owner 的 fencing token；旧 worker 不能使用新 token 写终态。 */
  completionAttemptId?: string;
  completingAt?: Date;
  completedAt?: Date;
  abortedAt?: Date;
};

export type S3DownloadAliasRecord = {
  aliasId: string;
  aliasKey: string;
  bucketName: string;
  objectKey: string;
  filename?: string;
  responseContentType?: string;
  createTime: Date;
  updateTime: Date;
  lastIssuedAt: Date;
  purgeAt: Date;
  disabledAt?: Date;
};

export type CreateS3DownloadAliasRecord = Omit<
  S3DownloadAliasRecord,
  'createTime' | 'updateTime'
> & {
  createTime?: Date;
  updateTime?: Date;
};

export type S3DownloadAliasSignVersion = 'v1' | 'v2';

export type CreateS3DownloadAccessUrlParams = {
  bucketName: string;
  objectKey: string;
  /** 显式绝对过期时间，优先于 `ttlMs`。签名仍按原规则向上取整至过期时间桶。 */
  expiredTime?: Date;
  /** 相对当前权威时钟的有效时长（毫秒）；推荐相对租期场景传入，避免调用方时钟偏差。 */
  ttlMs?: number;
  filename?: string;
  responseContentType?: string;
  /** filename 与 objectKey 均无法提取安全扩展名时的兜底扩展名（如由明确 MIME 推导）。 */
  fallbackExtension?: string;
};

export type ParsedS3SignedDownloadAlias = {
  version: S3DownloadAliasSignVersion;
  aliasId: string;
  expMinute36: string;
  sig: string;
  extension?: string;
};

export type S3ProxyDownloadPayload = {
  bucketName: string;
  objectKey: string;
  filename?: string;
  responseContentType?: string;
};

export type S3VerifiedDownloadPayload = S3ProxyDownloadPayload & {
  expiresAt: Date;
};

export type DeleteS3DownloadAliasByObjectParams = {
  bucketName: string;
  objectKey: string;
};

export type DeleteS3DownloadAliasByObjectsParams = {
  bucketName: string;
  objectKeys: string[];
};

export type S3UploadSessionRecord = {
  tokenHash: string;
  bucketName: string;
  objectKey: string;
  maxSize: number;
  uploadPolicy: S3UploadPolicy;
  fileHint?: S3UploadFileHint;
  metadata?: Record<string, string>;
  createTime: Date;
  expiresAt: Date;
  usedAt?: Date;
  revokedAt?: Date;
  multipart?: S3MultipartUploadSession;
};

export type CreateS3UploadSessionRecord = Omit<S3UploadSessionRecord, 'createTime'> & {
  createTime?: Date;
};

export type CreateS3UploadAccessUrlParams = {
  bucketName: string;
  objectKey: string;
  expiredTime: Date;
  maxSize: number;
  uploadPolicy: S3UploadPolicy;
  fileHint?: S3UploadFileHint;
  metadata?: Record<string, string>;
  multipart?: S3MultipartUploadSession;
};

export type S3ProxyUploadPayload = {
  bucketName: string;
  objectKey: string;
  maxSize: number;
  uploadPolicy: S3UploadPolicy;
  fileHint?: S3UploadFileHint;
  metadata?: Record<string, string>;
  multipart?: S3MultipartUploadSession;
};

export type UploadSessionUsePolicy = 'allow-retry' | 'mark-used' | 'reject-used';

/** 短下载链接签发各阶段耗时，供运行时接入日志或指标系统。 */
export type S3DownloadUrlTiming = {
  inputCount: number;
  uniqueAliasCount: number;
  reusedAliasCount: number;
  createdAliasCount: number;
  leaseTouchedCount: number;
  totalDurationMs: number;
  hmacDurationMs: number;
  aliasKeyHmacDurationMs: number;
  signatureHmacDurationMs: number;
  storeIoDurationMs: number;
  storeFindDurationMs: number;
  storeCreateDurationMs: number;
  storeTouchLeaseDurationMs: number;
  aliasReused: boolean;
  duplicateAliasRetry: boolean;
  leaseTouched: boolean;
};

export type CreateS3AccessLinkServiceOptions = {
  secret: string;
  routes: S3AccessLinkRoutes;
  stores: S3AccessLinkStores;
  clock?: S3AccessLinkClock;
  idGenerator?: Partial<S3AccessLinkIdGenerator>;
  uploadSessionUsePolicy?: UploadSessionUsePolicy;
  /** 签发下载短链使用的协议版本（默认 v2）；校验端始终同时兼容 v1 与 v2。 */
  downloadSignVersion?: S3DownloadAliasSignVersion;
  onDownloadUrlTiming?: (timing: S3DownloadUrlTiming) => void;
};

export type S3AccessLinkService = {
  /** 按与签发完全一致的安全后缀规则，从文件名、对象键或兜底后缀推导短链扩展名。 */
  resolveDownloadExtension: (params: {
    filename?: string;
    objectKey: string;
    fallbackExtension?: string;
  }) => string;
  createDownloadUrl: (params: CreateS3DownloadAccessUrlParams) => Promise<string>;
  createDownloadUrls: (params: CreateS3DownloadAccessUrlParams[]) => Promise<string[]>;
  verifyDownloadAlias: (signedAlias: string) => Promise<S3VerifiedDownloadPayload>;
  revokeDownloadAlias: (aliasId: string) => Promise<void>;
  deleteDownloadAliasByObject: (params: DeleteS3DownloadAliasByObjectParams) => Promise<void>;
  deleteDownloadAliasByObjects: (params: DeleteS3DownloadAliasByObjectsParams) => Promise<void>;
  createUploadUrl: (params: CreateS3UploadAccessUrlParams) => Promise<string>;
  verifyUploadToken: (token: string) => Promise<S3ProxyUploadPayload>;
  markMultipartCompleting: (params: {
    token: string;
    completingAt?: Date;
    /** 兼容旧绝对抢占截止点；同时传入 `leaseMs` 时由 `leaseMs` 优先接管。 */
    reclaimBefore?: Date;
    /** 相对租期毫秒数；显式传入时优先于 `reclaimBefore`。 */
    leaseMs?: number;
  }) => Promise<string | null>;
  markMultipartCompleted: (params: {
    token: string;
    completionAttemptId: string;
    completedAt?: Date;
  }) => Promise<boolean>;
  markMultipartCompleteFailed: (params: {
    token: string;
    completionAttemptId: string;
    abortedAt?: Date;
  }) => Promise<boolean>;
  markMultipartAborted: (params: { token: string; abortedAt?: Date }) => Promise<boolean>;
  revokeUploadToken: (token: string) => Promise<void>;
};

export type ResolvedS3AccessLinkServiceOptions = Omit<
  CreateS3AccessLinkServiceOptions,
  'clock' | 'idGenerator' | 'uploadSessionUsePolicy' | 'downloadSignVersion'
> & {
  clock: S3AccessLinkClock;
  idGenerator: S3AccessLinkIdGenerator;
  uploadSessionUsePolicy: UploadSessionUsePolicy;
  downloadSignVersion: S3DownloadAliasSignVersion;
};
