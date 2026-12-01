# FastGPT Java 17 SDK (`io.github.fastgpt-apps:fastgpt-sdk`) Architecture & Publishing Design

## 1. 目标与坐标约定

- **Maven 坐标**: `io.github.fastgpt-apps:fastgpt-sdk`（初始版本 `0.1.0-beta.1`，与 Python/Go beta 阶段保持一致；Java 包名保持 `cn.fastgpt.sdk.*`）。
- **目录与发布模式**: 直接维护并从 `labring/FastGPT/sdk/java` 发布到 Sonatype Maven Central（`CENTRAL_PORTAL`），不拆分独立镜像仓库。
- **运行基线与依赖最小化**:
  - **JDK 17 LTS**（`sourceCompatibility = 17`, `targetCompatibility = 17`）
  - 传输层基于 JDK 内置 `java.net.http.HttpClient`
  - 仅引入 `com.fasterxml.jackson.core:jackson-databind:2.18.3`（声明为 Gradle `api` 编译依赖，支撑公共签名中的 `JsonNode`）；请求/响应可观测性统一由 `FastGPTHooks` 承担

## 2. 四语言同构 Codegen 架构

`sdk/openapi-codegen` 以单一 `sdk-ir.json` (`irVersion = "1.0.0"`) 为唯一权威中间表示：
-新增 `sdk/openapi-codegen/src/javaEmitter.ts`，导出 `emitJavaFiles(ir: SdkIrDocument): Record<string, string>`，生成：
  - `sdk/java/src/main/java/cn/fastgpt/sdk/generated/models/*.java`（请求 `*Params`、顶层请求密封联合 `sealed interface`、响应 `*Res`、嵌套内联静态类、`ChatMessage` / `DatasetTagInput` / `AuthProxyInput`）
  - `sdk/java/src/main/java/cn/fastgpt/sdk/generated/resources/OperationSpecs.java`（全部 47 个活跃 System OpenAPI 契约元数据）
  - `sdk/java/src/main/java/cn/fastgpt/sdk/generated/resources/<Domain>Resource.java` 与 `Async<Domain>Resource.java`（10 个同步 + 10 个异步资源类，各 48 个方法含 `completionsV2Stream` 双模态流式入口）
- `sdk/openapi-codegen/src/index.ts` 与 `scripts/run.mjs` 统一执行：
  - 单次 `compileSdkArtifacts(precomputedIr?)` 编译 TS / Python / Go / Java 产物
  - `writeSdkArtifacts()` 自动写盘并清理 `generated/` 下的孤立旧 `.java` 文件
  - `checkSdkArtifactsDrift()`（`pnpm sdk:check`）同时校验内容漂移与多余孤立 `.java` 文件

## 3. 核心运行时与安全不变量

1. **`JsonField<T>` 三态语义**：
   - `JsonField.ofMissing()`（未传字段，通过 `JsonField.MissingFilter` 从 JSON/Query/Multipart `data` 中省略）
   - `JsonField.ofNull()`（显式传递 JSON `null`；Transport 内部全程使用 Jackson `ObjectNode` 组装字段而非 `LinkedHashMap`，避免 `NON_NULL` 误删显式 `null`）
   - `JsonField.of(zeroValue)`（显式零值 `""`、`0L`、`false`、`List.of()` 完整保留）
2. **重定向与状态码严格校验**：
   - `HttpClient.Redirect.NEVER` 与 `HttpURLConnection.setInstanceFollowRedirects(false)`；任何 `3xx` 重定向不自动跟随且映射为基类 `FastGPTException`（不误归为 `FastGPTServerException`），并对 `Location` 执行密钥脱敏。
3. **非重放端点（`datasets.collections.batchDownload`, `retryable = false`）TCP 隔离**：
   - `resolveMaxRetries` 对 `retryable == false` 强制返回 `0`。
   - 由于 OpenJDK 17 内置 `HttpClient`（`MultiExchange.canRetryRequest`）及 `HttpURLConnection` 对未读到响应头的 `GET` 断连均有隐式重放行为，非重放端点通过 `SingleShotHttp1Transport`（直连 `Socket`/`SSLSocket` 并启用 `HTTPS` 主机名校验、显式 `Connection: close`、支持 `Content-Length` 与 `Transfer-Encoding: chunked`）保证单次请求严格只建连 1 次 TCP、零重放；由 JUnit `ServerSocket` 断连测试验证服务端仅收到 1 次 TCP accept。
4. **流式资源与超时隔离**：
   - `ChatStream` 实现 `Iterable<ChatSseEvent>` + `AutoCloseable`，按字节准确拆分 UTF-8 跨分片多字节字符及 `\r\n` / `\r` / `\n` 帧，执行单一消费者独占锁，缺失 `[DONE]` 抛出 `FastGPTNetworkException`，支持 `resumePhase`、`fastAnswer`、`reasoning_content` 与 `InteractivePayload` 提取。
   - `BinaryStream` 严格分离 `eof` 与 `closed`，正常读至 EOF 后再调用 `close()` 不触发伪造中断或 `onError` 回调。
   - SSE 与二进制下载仅对建连/响应头握手阶段施加超时，不在流式传输中途误杀长连接。
5. **敏感信息全链路脱敏**：
   - `SecretRedactor` 脱敏请求日志钩子（Headers/URL）、`FastGPTException` 消息/URL 及 `sanitizeCause` 异常链中的 `Bearer` Token、`fastgpt-*`/`openapi-*`、Query 参数 `ticket`/`token`/`apiKey` 与 `/system/file/u/...` 路径令牌。

## 4. 服务门面与双客户端封装

- 同步入口 `FastGPTClient` 与异步入口 `FastGPTAsyncClient` 均实现 `AutoCloseable`，挂载 `apps()`、`chat()`、`datasets()`、`models()`。
- `services/` 继承生成资源类并扩展：
  - `AppsLogsService.searchAutoPaging`（Cursor 自动分页）
  - `AppsLogsService.listUsersAutoPaging`、`ChatHistoriesService.listAutoPaging`、`ChatRecordsService.listAutoPaging`、`DatasetsService.listAutoPaging`、`DatasetsCollectionsService.listAutoPaging`、`DatasetsDataService.listAutoPaging`（Offset 自动分页，遵循 `offset` 优先于 `pageNum` 的服务端归一化规则）
  - `ChatService.interactive()` / `AsyncChatService.interactive()`（`extractInteractive`、`unwrapInteractive`、`replyUserSelect`、`replyUserForm`）

## 5. Gradle 构建与 Maven Central 发布指南

- 构建脚本：[`sdk/java/build.gradle.kts`](../../sdk/java/build.gradle.kts) 集成 `com.vanniktech.maven.publish` (`0.30.0`)，`SonatypeHost.CENTRAL_PORTAL`（`automaticRelease = true`）+ `signAllPublications()`（无签名环境自动降级允许 `publishToMavenLocal`）。
- GitHub Actions 发布 Workflow（[`.github/workflows/publish-sdks.yml`](../../.github/workflows/publish-sdks.yml) 的 `java` job）：
  1. 触发条件：`tags: ["sdk-java-v*"]` 与 `workflow_dispatch`（`target=java|all`）。
  2. 步骤：`actions/setup-java@v4`（Temurin JDK 17 + Gradle cache）、校验 `gradle.properties` 与 `FastGPTVersion.java` 版本一致性、运行 `./gradlew --no-daemon clean check javadoc`、在配置了 `ORG_GRADLE_PROJECT_mavenCentralUsername`、`ORG_GRADLE_PROJECT_mavenCentralPassword`、`ORG_GRADLE_PROJECT_signingInMemoryKey`、`ORG_GRADLE_PROJECT_signingInMemoryKeyPassword` 后执行 `./gradlew --no-daemon publishAllPublicationsToMavenCentralRepository`。
