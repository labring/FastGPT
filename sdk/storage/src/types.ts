import type { Readable } from 'node:stream';

/**
 * 对象存储（S3/MinIO/OSS/COS/...）统一类型定义。
 *
 * 设计目标：
 * - **与厂商无关**：业务侧只依赖这些类型，不直接依赖具体云 SDK 的类型。
 * - **Node 友好**：避免 DOM 专属类型（例如 `Blob` / `ReadableStream`），在服务端环境开箱即用。
 * - **可扩展**：当新增厂商或能力（分页、分片上传、ACL 等）时，优先在这里扩展类型，再由各 adapter 负责实现。
 */

/**
 * 存储桶名称（Bucket name）。
 *
 * 说明：
 * - 本质上是 string，但为了语义清晰单独起别名。
 * - 具体命名规则由厂商决定（长度、字符集、是否全局唯一等）。
 */
export type StorageBucketName = string;

/**
 * 对象 key（Object key / object path）。
 *
 * 说明：
 * - 在同一个 bucket 内唯一标识一个对象。
 * - 通常形如：`a/b/c.txt`（用 `/` 形成“目录”层级，但对象存储并不是真正的目录结构）。
 * - SDK 统一限制为 1 - 800 UTF-8 bytes，并拒绝不可移植的控制字符、反斜线、空路径段和 `.`/`..` 路径段。
 * - 空格、`+`、`#`、`&`、`%`、`?`、中文和 emoji 均为合法字符，由 adapter 在 URL 层编码。
 */
export type StorageObjectKey = string;

/**
 * 对象元数据（Metadata）。
 *
 * 说明：
 * - 用于承载用户自定义键值对（以及 adapter 可能返回的部分系统字段）。
 * - 由于不同厂商对 key/value 的限制差异较大，这里使用宽泛的 `Record<string, string>`，由 adapter 做必要的转换/过滤。
 *
 * 建议：
 * - 自定义 key 尽量使用小写 ASCII 与短横线/下划线，避免特殊字符与大小写歧义。
 */
export type StorageObjectMetadata = Record<string, string>;

/**
 * 上传内容（body）支持的类型（Node.js 环境）。
 *
 * - `Buffer`: 二进制内容（推荐用于小/中等体积文件）。
 * - `string`: 文本内容（注意编码，一般为 UTF-8）。
 * - `Readable`: 流式上传（推荐用于大文件，避免内存峰值）。
 *
 * 说明：
 * - 这里刻意不引入浏览器侧类型（如 `Blob`），让该包在服务端 tsconfig 下更稳定。
 */
export type StorageUploadBody = Buffer | string | Readable;

/**
 * `ensureBucket` 的返回结果。
 */
export type EnsureBucketResult = {
  /** 调用前 bucket 是否已经存在。 */
  exists: boolean;
  /** 本次调用是否创建了 bucket（存在则为 false）。 */
  created: boolean;
  /** bucket 名称（回显）。 */
  bucket: StorageBucketName;
};

/**
 * 上传对象入参。
 */
export type UploadObjectParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 上传内容。 */
  body: StorageUploadBody;

  /**
   * MIME 类型（Content-Type），可选。
   *
   * 示例：`image/png`、`application/pdf`、`text/plain; charset=utf-8`
   */
  contentType?: string;

  /**
   * 内容长度（字节），可选。
   *
   * 说明：
   * - 某些 SDK/厂商在特定上传方式下需要该值；不填时可能由 SDK 自动计算或走 chunked 传输。
   */
  contentLength?: number;

  /**
   * 内容展示方式（Content-Disposition），可选。
   *
   * 示例：
   * - `inline`
   * - `attachment; filename="report.pdf"`
   */
  contentDisposition?: string;

  /**
   * 自定义元数据（key/value），可选。
   *
   * 注意：
   * - 不同厂商会使用不同的 header 前缀/命名规则（例如 `x-amz-meta-` 等），adapter 会负责映射。
   * - 元数据大小、字符集限制由厂商决定；尽量保持 key 简洁并控制总体大小。
   */
  metadata?: StorageObjectMetadata;

  /**
   * 取消已发起的上传，可选。
   *
   * 说明：
   * - 触发后 adapter 必须尽快终止底层请求，并以取消错误拒绝当前 Promise
   *   （优先透传 `Error` 类型的 `abortSignal.reason`，否则构造 `name: 'AbortError'` 的错误）。
   * - 流式 body 会被销毁；调用方不要再复用该流。
   */
  abortSignal?: AbortSignal;
};

/**
 * 上传对象返回结果（最小回执）。
 *
 * 说明：
 * - 目前仅回传 `bucket` 与 `key`，不包含 ETag/版本号/校验和等信息；
 *   若业务侧需要这些字段，可以在后续迭代中扩展。
 */
export type UploadObjectResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * Multipart 上传完成时提交的分片回执。
 *
 * `etag` 由对象存储在上传分片时返回，业务层不应自行计算或修改。
 */
export type MultipartUploadPart = {
  /** 分片编号，从 1 开始。 */
  partNumber: number;
  /** 对象存储返回的分片 ETag。 */
  etag: string;
};

/** 初始化 Multipart 上传入参。 */
export type CreateMultipartUploadParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** MIME 类型（Content-Type），可选。 */
  contentType?: string;
  /** 内容展示方式（Content-Disposition），可选。 */
  contentDisposition?: string;
  /** 自定义元数据，可选。 */
  metadata?: StorageObjectMetadata;
};

/** 初始化 Multipart 上传结果。 */
export type CreateMultipartUploadResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 厂商生成的 Multipart upload id，仅供服务端使用。 */
  uploadId: string;
};

/** 上传单个 Multipart 分片入参。 */
export type UploadMultipartPartParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 初始化 Multipart 时返回的 upload id。 */
  uploadId: string;
  /** 分片编号，从 1 开始。 */
  partNumber: number;
  /** 当前分片内容。 */
  body: StorageUploadBody;
  /** 当前分片字节数，避免依赖 chunked 传输。 */
  contentLength: number;
  /** 调用方断开时取消当前 provider 分片请求。 */
  abortSignal?: AbortSignal;
};

/** 上传单个 Multipart 分片结果。 */
export type UploadMultipartPartResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** Multipart upload id。 */
  uploadId: string;
  /** 分片编号。 */
  partNumber: number;
  /** 对象存储返回的分片 ETag。 */
  etag: string;
};

/** 完成 Multipart 上传入参。 */
export type CompleteMultipartUploadParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 初始化 Multipart 时返回的 upload id。 */
  uploadId: string;
  /** 已成功上传的分片回执，按分片编号提交。 */
  parts: MultipartUploadPart[];
};

/** 完成 Multipart 上传结果。 */
export type CompleteMultipartUploadResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 已生成的最终对象 key。 */
  key: StorageObjectKey;
};

/** 取消 Multipart 上传入参。 */
export type AbortMultipartUploadParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 初始化 Multipart 时返回的 upload id。 */
  uploadId: string;
};

/** 取消 Multipart 上传结果。 */
export type AbortMultipartUploadResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 被取消的 Multipart upload id。 */
  uploadId: string;
};

/**
 * 下载字节范围（闭区间 `[start, end]`，与 HTTP `Range: bytes=start-end` 一致）。
 */
export type StorageByteRange = {
  /** 起始字节偏移（0-based，包含）。 */
  start: number;
  /** 结束字节偏移（0-based，包含，需 >= start）。 */
  end: number;
};

/**
 * 下载对象入参。
 */
export type DownloadObjectParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 可选字节范围（闭区间 `[start, end]`，用于 HTTP Range 分片读取）。 */
  range?: StorageByteRange;
  /** 调用方停止消费时用于取消底层下载请求并释放连接。 */
  abortSignal?: AbortSignal;
};

/**
 * 下载对象结果（流式）。
 */
export type DownloadObjectResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;

  /**
   * 对象内容（Node.js 可读流）。
   *
   * 使用建议：
   * - 直接 pipe 到文件或 HTTP 响应，避免一次性读入内存：
   *   `body.pipe(fs.createWriteStream(...))`
   */
  body: Readable;
};

/**
 * 删除单个对象入参。
 */
export type DeleteObjectParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 删除单个对象结果（最小回执）。
 */
export type DeleteObjectResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 批量删除对象入参（按 key 列表）。
 */
export type DeleteObjectsParams = {
  /** 要删除的对象 key 列表。 */
  keys: StorageObjectKey[];
};

/**
 * 批量删除对象结果。
 */
export type DeleteObjectsResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 删除失败的对象 key 列表。 */
  keys: StorageObjectKey[];
};

/**
 * 生成上传预签名 URL 入参。
 */
export type PresignedPutUrlParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 过期时间（秒），可选，默认 1800 秒。 */
  expiredSeconds?: number;

  /**
   * MIME 类型（Content-Type），可选。
   *
   * 示例：`image/png`、`application/pdf`、`text/plain; charset=utf-8`
   */
  contentType?: string;

  /**
   * 自定义元数据（key/value），可选。
   *
   * 注意：
   * - 不同厂商会使用不同的 header 前缀/命名规则（例如 `x-amz-meta-` 等），adapter 会负责映射。
   * - 元数据大小、字符集限制由厂商决定；尽量保持 key 简洁并控制总体大小。
   */
  metadata?: StorageObjectMetadata;
};

/**
 * 生成上传预签名 URL 结果。
 */
export type PresignedPutUrlResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 可直接访问的临时 URL。 */
  url: string;
  /**
   * 与本次 PUT 直传相关的“需要带上的 header”集合。
   *
   * 说明：
   * - 不同厂商对自定义元数据的 header 前缀不同（例如 S3 是 `x-amz-meta-*`，COS 是 `x-cos-meta-*`，OSS 是 `x-oss-meta-*`）。
   * - 为了让调用方在前端直传时更容易使用，这里统一通过该字段返回 adapter 期望的 header key/value。
   *
   * 注意：
   * - 该字段名历史原因沿用 `metadata`，但语义更接近“headers”而非纯业务元数据。
   */
  metadata: Record<string, string>;
};

/**
 * 生成下载预签名 URL 入参。
 */
export type PresignedGetUrlParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 过期时间（秒），可选，默认 1800 秒。 */
  expiredSeconds?: number;
  /**
   * 请求覆盖下载响应的 Content-Type。
   * 若底层 provider 不支持响应头覆盖，则沿用对象保存时的 Content-Type。
   */
  responseContentType?: string;
};

/**
 * 生成下载预签名 URL 结果。
 */
export type PresignedGetUrlResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 可直接访问的临时 URL。 */
  url: string;
};

/**
 * 生成公共对象的访问 URL 入参。
 */
export type GeneratePublicGetUrlParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 生成公共对象的访问 URL 结果。
 */
export type GeneratePublicGetUrlResult = {
  /** 可直接访问的公共 URL。 */
  url: string;
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 列表查询入参（按前缀过滤）。
 *
 */
export type ListObjectsParams = {
  /**
   * 前缀过滤（prefix），可选。
   *
   * 示例：`team/123/` 会列出该前缀下的所有对象 key。
   */
  prefix?: string;
  /** 按页串行消费，提供时不在内存累积，返回结果的 keys 为空。
   * 第二个参数为当前页对象的最后修改时间（毫秒）。缺失或无效的时间不写入 Map。 */
  onPage?: (
    keys: StorageObjectKey[],
    modifiedAt?: ReadonlyMap<StorageObjectKey, number>
  ) => Promise<void>;
};

/**
 * 列表查询结果（仅返回 key 列表）。
 */
export type ListObjectsResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key 列表。 */
  keys: StorageObjectKey[];
};

/**
 * 复制对象入参。
 */
export type CopyObjectParams = {
  /** 源对象 key。 */
  sourceKey: StorageObjectKey;
  /** 目标对象 key。 */
  targetKey: StorageObjectKey;
};

/**
 * 复制对象结果。
 */
export type CopyObjectResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 源对象 key。 */
  sourceKey: StorageObjectKey;
  /** 目标对象 key。 */
  targetKey: StorageObjectKey;
};

/**
 * 获取对象元数据入参。
 */
export type GetObjectMetadataParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 获取对象元数据结果。
 */
export type GetObjectMetadataResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 元数据。 */
  metadata: StorageObjectMetadata;
  /** MIME 类型（Content-Type）。 */
  contentType?: string;
  /** 内容长度（字节）。 */
  contentLength?: number;
  /** ETag。 */
  etag?: string;
};

/**
 * 按前缀批量删除入参（高危）。
 *
 * 说明：
 * - 通常实现方式是：先按 prefix 列出对象，再分批删除。
 * - 这可能会产生较多 API 调用与费用，并且在对象数很大时耗时较长。
 */
export type DeleteObjectsByPrefixParams = {
  /**
   * 前缀（prefix），必须为**非空字符串**。
   *
   * 安全原因：
   * - 若允许空字符串，等价于删除整个 bucket 内所有对象，风险极高。
   *
   * 建议：
   * - 使用强业务隔离前缀，例如：`team/{teamId}/`、`dataset/{datasetId}/`。
   */
  prefix: string;
};

/**
 * 判断对象是否存在入参。
 */
export type ExistsObjectParams = {
  /** 对象 key。 */
  key: StorageObjectKey;
};

/**
 * 判断对象是否存在结果。
 */
export type ExistsObjectResult = {
  /** bucket 名称。 */
  bucket: StorageBucketName;
  /** 对象 key。 */
  key: StorageObjectKey;
  /** 对象是否存在。 */
  exists: boolean;
};
