# @fastgpt-sdk/storage

FastGPT 的对象存储 SDK，提供 **统一的、与厂商无关的**存储接口（S3/MinIO/OSS/COS 等），用于上传、下载、删除、列举对象以及获取元数据。

> 本包为 ESM（`"type": "module"`），并要求 Node.js **>= 20**。

## 安装

```bash
pnpm add @fastgpt-sdk/storage
```

## 快速开始

```ts
import { createStorage } from '@fastgpt-sdk/storage';
import { createWriteStream } from 'node:fs';

const storage = createStorage({
  vendor: 'minio',
  bucket: 'my-bucket',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9000',
  credentials: {
    accessKeyId: process.env.MINIO_ACCESS_KEY ?? '',
    secretAccessKey: process.env.MINIO_SECRET_KEY ?? ''
  },
  // minio 常见配置：若你的服务不支持 virtual-host 访问方式，可打开它
  forcePathStyle: true
});

// 1) 确保 bucket 存在（不存在则尝试创建）
await storage.ensureBucket();

// 2) 上传
await storage.uploadObject({
  key: 'demo/hello.txt',
  body: 'hello fastgpt',
  contentType: 'text/plain; charset=utf-8',
  metadata: {
    app: 'fastgpt',
    purpose: 'readme-demo'
  }
});

// 3) 下载（流式）
const { body } = await storage.downloadObject({ key: 'demo/hello.txt' });
body.pipe(createWriteStream('/tmp/hello.txt'));

// 4) 删除
await storage.deleteObject({ key: 'demo/hello.txt' });

// 5) 释放资源（部分 adapter 可能是空实现）
await storage.destroy();
```

## 配置（IStorageOptions）

通过 `vendor` 字段选择适配器（判别联合），不同厂商的配置项在 `IStorageOptions` 上有清晰的类型约束与中文 JSDoc。

### AWS S3

```ts
import { createStorage } from '@fastgpt-sdk/storage';

const storage = createStorage({
  vendor: 'aws-s3',
  bucket: 'my-bucket',
  region: 'ap-northeast-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? ''
  }
});
```

### MinIO / 其他 S3 兼容

MinIO 使用 AWS S3 客户端。连接 Sealos MinIO 时保留 `vendor: 'minio'` 并设置 `forcePathStyle: true`。此适配器会为批量删除请求添加 `Content-MD5`，包括按前缀删除和历史 key 删除。已有对象和配置无需迁移。

```ts
import { createStorage } from '@fastgpt-sdk/storage';

const storage = createStorage({
  vendor: 'minio',
  bucket: 'my-bucket',
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9000',
  credentials: {
    accessKeyId: process.env.MINIO_ACCESS_KEY ?? '',
    secretAccessKey: process.env.MINIO_SECRET_KEY ?? ''
  },
  forcePathStyle: true
});
```

#### 从 0.9.1 迁移 MinIO 子类（破坏性变更）

本次直接移除 `MinioStorageAdapter` 的受保护字段 `minioClient`。仅通过 `createStorage` 或 `IStorage` 使用存储服务的调用方无需修改。自定义子类若访问 `this.minioClient`，升级前需替换这些调用并重新编译。

例如，原来的 `this.minioClient.bucketExists(this.bucketName)` 可改用继承的 S3 客户端。请在子类所在项目直接声明 `@aws-sdk/client-s3` 依赖。以下示例只检查桶是否存在，保留权限和网络错误。调用 `ensureBucket()` 则可能在桶不存在时创建它。

```ts
import { HeadBucketCommand, NotFound } from '@aws-sdk/client-s3';
import { MinioStorageAdapter } from '@fastgpt-sdk/storage';

class CustomStorage extends MinioStorageAdapter {
  async exists(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucketName }));
      return true;
    } catch (error) {
      if (error instanceof NotFound) return false;
      throw error;
    }
  }
}
```

删除对象时请调用适配器的 `deleteObject`、`deleteObjectsByMultiKeys` 或 `deleteObjectsByPrefix`，以复用 MinIO 的校验和与超时处理。

### 阿里云 OSS

```ts
import { createStorage } from '@fastgpt-sdk/storage';

const storage = createStorage({
  vendor: 'oss',
  bucket: 'my-bucket',
  region: 'oss-cn-hangzhou',
  endpoint: process.env.OSS_ENDPOINT, // 视你的部署与 SDK 配置而定
  credentials: {
    accessKeyId: process.env.OSS_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.OSS_ACCESS_KEY_SECRET ?? ''
  },
  cname: false,
  internal: false
});
```

### 腾讯云 COS

```ts
import { createStorage } from '@fastgpt-sdk/storage';

const storage = createStorage({
  vendor: 'cos',
  bucket: 'my-bucket',
  region: 'ap-guangzhou',
  credentials: {
    accessKeyId: process.env.COS_SECRET_ID ?? '',
    secretAccessKey: process.env.COS_SECRET_KEY ?? ''
  },
  protocol: 'https:',
  useAccelerate: false
});
```

## API（IStorage）

`createStorage(options)` 返回一个实现了 `IStorage` 的实例：

- **`ensureBucket()`**: 确保 bucket 存在（不存在时**可能**尝试创建，取决于 vendor 与权限；部分厂商仅做存在性校验并直接抛错）。
- **`checkObjectExists({ key })`**: 判断对象是否存在。
- **`uploadObject({ key, body, contentType?, contentLength?, contentDisposition?, metadata? })`**: 上传对象。
- **`downloadObject({ key })`**: 下载对象（返回 `Readable`）。
- **`deleteObject({ key })`**: 删除单个对象。
- **`deleteObjectsByMultiKeys({ keys })`**: 按 key 列表批量删除（返回失败 key 列表）。
- **`deleteObjectsByRawKeys({ keys })`**: 按 key 列表批量删除**原始遗留 key**（跳过格式断言，仅供删除业务侧已确认存在的历史非规范 key；含 ASCII 控制字符的 key 在 OSS/COS 上走单对象删除，避免 XML 序列化改写 key）。
- **`deleteObjectsByPrefix({ prefix })`**: 按前缀批量删除（高危，务必使用非空 prefix；返回失败 key 列表）。
- **`generatePresignedPutUrl({ key, expiredSeconds?, metadata? })`**: 生成 **PUT** 预签名 URL（用于前端直传）。
- **`generatePresignedGetUrl({ key, expiredSeconds? })`**: 生成 **GET** 预签名 URL（用于临时授权下载）。
- **`listObjects({ prefix? })`**: 列出对象 key（可按前缀过滤；不传则列出整个 bucket 内对象）。
- **`getObjectMetadata({ key })`**: 获取对象元数据。
- **`destroy()`**: 资源清理/连接释放。

> 重要：当前实现状态（以代码为准）：
> - `generatePresignedPutUrl`：**AWS S3 / MinIO / COS / OSS 已实现**。
> - `generatePresignedGetUrl`：**AWS S3 / MinIO / COS / OSS 已实现**。

### 预签名 PUT 直传示例（浏览器 / 前端）

`generatePresignedPutUrl` 返回的 `metadata` 字段语义更接近“需要带上的 headers”（不同厂商前缀不同，如 `x-oss-meta-*` / `x-cos-meta-*`）。

```ts
const { url: putUrl, metadata } = await storage.generatePresignedPutUrl({
  key: 'demo/hello.txt',
  expiredSeconds: 600,
  metadata: { app: 'fastgpt', purpose: 'direct-upload' }
});

await fetch(putUrl, {
  method: 'PUT',
  headers: {
    // 将 adapter 返回的 headers 带上（若为空对象也没关系）
    ...metadata,
    'content-type': 'text/plain; charset=utf-8'
  },
  body: 'hello fastgpt'
});
```

## 错误与异常

导出的错误类型：

- **`NoSuchBucketError`**: bucket 不存在（部分 adapter 会用它包装底层错误）。
- **`NoBucketReadPermissionError`**: bucket 无读取权限（部分 adapter 会用它包装底层错误）。
- **`EmptyObjectError`**: 下载时对象为空（例如底层 SDK 返回 `Body` 为空）。
- **`InvalidStorageObjectKeyError`**: key/prefix 未通过 SDK 统一预检；`reason`、`field`、`actualBytes` 和 `maxBytes` 可用于结构化处理。

建议你在业务层做分层处理：可恢复错误（重试/提示权限）与不可恢复错误（配置错误/接口未实现）。

## 注意事项

- **key 使用统一规范**：所有 adapter 都在远端请求前要求 1 - 800 UTF-8 bytes，拒绝前导 `/`、反斜线、连续 `//`、控制字符和 `.`/`..` 路径段；空格及 `+ # & % ?`、中文、emoji 可正常使用。
- **按前缀删除是高危操作**：`prefix` 必须是非空字符串；强烈建议使用业务隔离前缀（例如 `team/{teamId}/`），避免误删整桶。
- **metadata 厂商差异**：不同厂商对元数据 key 前缀/大小写/可用字符/大小限制不同，建议使用简单 ASCII key，并控制总体大小。
- **流式下载/上传**：大文件建议使用 `Readable`，减少内存峰值。

## 开发与构建

```bash
pnpm --filter @fastgpt-sdk/storage dev
pnpm --filter @fastgpt-sdk/storage build
pnpm --filter @fastgpt-sdk/storage test:unit
pnpm --filter @fastgpt-sdk/storage typecheck:test
```

真实对象存储的统一契约测试位于 `sdk/storage/test/integration`。复制
`sdk/storage/.env.test.example` 为 `sdk/storage/.env.test.local`，填写凭证并将对应
`STORAGE_TEST_<PROVIDER>_ENABLED` 设置为 `true`，并配置对应的
`STORAGE_TEST_<PROVIDER>_BUCKET` 后运行。测试桶名必须以 `fastgpt-sdk-` 开头：

```bash
pnpm --filter @fastgpt-sdk/storage test:integration
pnpm --filter @fastgpt-sdk/storage test:integration:common
pnpm --filter @fastgpt-sdk/storage test:integration:minio
```

集成测试分为两层：

- `test/integration/common`：26 个 `IStorage` 通用契约，每个启用的 provider 都运行完全相同的用例，包含 ETag、800 字节 Unicode key、预签名 headers、流式取消，以及 1000 条分页/批量删除边界。
- `test/integration/minio` 覆盖中断运行后的桶重建、400/1000 条分页边界、URL 编码、批删 XML 校验和、部分失败、公共策略、真实 HTTP socket 超时和下载取消。
- `test/integration/transport`：2 个无需云凭证的 OSS/COS 真实 socket 取消用例。

每个 provider 使用配置中的固定专用测试桶。云端 provider 每次 suite 启动和结束时只清理该桶中的对象并保留空桶，避免全局 bucket 名称删除后的最终一致性窗口；MinIO 专项测试仍会删除并重建桶以验证自动创建行为。不要对同一组测试配置并发运行集成测试。未启用的 provider 会被跳过。

发布前会执行 `prepublishOnly` 自动构建产物到 `dist/`。
