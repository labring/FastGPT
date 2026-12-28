# FastGPT Java SDK

> [!WARNING]
> **Version compatibility (`main` = upcoming `0.2.0`)**: Documentation and APIs on `main` target **`0.2.0`**, which ships alongside **FastGPT `>= v4.19.0`** (`0.1.0` is frozen / EOL and targets **FastGPT `v4.18.x`** only).
> The currently published Maven Central artifact is still **`0.1.0`** — if your FastGPT server is on **`v4.18.x`**, keep `0.1.0` pinned and follow the [`0.1.0` Java SDK docs](https://doc.fastgpt.io/openapi/sdk/java) instead of copying `0.2.0` `prompt.isPending()` / `interruptId` snippets below (which do not compile against `0.1.0`).
> Full compatibility matrix & `0.1.0 -> 0.2.0` migration guide: [Releases & Migration](https://doc.fastgpt.io/openapi/sdk/migration) ([中文](https://doc.fastgpt.cn/openapi/sdk/migration) | AI agent Markdown: `https://doc.fastgpt.io/openapi/sdk/migration.md` / `https://doc.fastgpt.cn/openapi/sdk/migration.md`).

Official **FastGPT System OpenAPI Java 17 SDK** (`io.github.fastgpt-apps:fastgpt-sdk`), generated from FastGPT's OpenAPI Intermediate Representation (IR) with idiomatic synchronous (`FastGPTClient`) and asynchronous (`FastGPTAsyncClient`) APIs built directly on JDK `java.net.http.HttpClient`.

## Requirements

- **Java 17+** (LTS baseline)
- Single minimal compile dependency: `com.fasterxml.jackson.core:jackson-databind` (`2.18.3`, exposed as `api` for public `JsonNode` signatures) and request/response observability via `FastGPTHooks`

## Installation

> The snippets below reference **`0.1.0`** (the current published artifact on Maven Central for **FastGPT `v4.18.x`**). Switch to **`0.2.0`** once it ships alongside **FastGPT `v4.19.0` GA**; see [Releases & Migration](https://doc.fastgpt.io/openapi/sdk/migration).

### Gradle (Kotlin DSL)

```kotlin
dependencies {
  // FastGPT v4.18.x (current published GA); upgrade to 0.2.0 alongside FastGPT >= v4.19.0
  implementation("io.github.fastgpt-apps:fastgpt-sdk:0.1.0")
}
```

### Maven

```xml
<dependency>
  <groupId>io.github.fastgpt-apps</groupId>
  <artifactId>fastgpt-sdk</artifactId>
  <!-- FastGPT v4.18.x (current published GA); upgrade to 0.2.0 alongside FastGPT >= v4.19.0 -->
  <version>0.1.0</version>
</dependency>
```

## Quick Start

### Synchronous Client & Chat Completions

For app logs, use a personal API key with chat log access and specify the app ID in the request or client defaults. App keys can manage sessions across users in the bound app but cannot read logs.

Pass the API key to the client builder. In the examples below, `apiKey` comes from
your application's secret configuration and `appId` is the ID of the app you want to chat with.
Unless you configure a different service URL, the SDK uses `https://cloud.fastgpt.cn`.

```java
import cn.fastgpt.sdk.FastGPTClient;
import cn.fastgpt.sdk.generated.models.ChatCompletionsV2Params;
import cn.fastgpt.sdk.generated.models.ChatMessage;
import java.util.List;

try (FastGPTClient client = FastGPTClient.builder()
    .apiKey(apiKey)
    .defaultAppId(appId)
    .build()) {
  var res = client.chat().completionsV2(
      ChatCompletionsV2Params.builder()
          .chatId("session-1")
          .messages(List.of(ChatMessage.user("Summarize FastGPT workflow architecture.")))
          .build());
  System.out.println(res.choices().get(0).message().content().text());
}
```

### Asynchronous Client (`CompletableFuture`)

```java
import cn.fastgpt.sdk.FastGPTAsyncClient;

try (FastGPTAsyncClient client = FastGPTAsyncClient.builder()
    .apiKey(apiKey)
    .build()) {
  client.models().list().thenAccept(res -> System.out.println(res.models().size())).join();
}
```

### Self-hosted Instance

Set `.baseUrl(serviceUrl)` when creating a client for a self-hosted instance.
Use an API key and app ID from that same instance. The SDK adds `/api` if needed.

```java
FastGPTClient.builder()
    .baseUrl(serviceUrl)
    .apiKey(apiKey)
    .defaultAppId(appId)
    .build();
```

The same `.baseUrl(serviceUrl)` and `.apiKey(apiKey)` options are available on the async builder.

### Optional Environment Variable Fallbacks

- `FASTGPT_BASE_URL` is used only if no nonblank `.baseUrl(...)` was supplied. If neither is set, the SDK uses `https://cloud.fastgpt.cn`.
- `FASTGPT_API_KEY` is used only if no key is supplied by the request, an API key provider, or the client builder.

### SSE Streaming & Interactive Workflow Resumption

> The example below targets upcoming **`0.2.0`** (`FastGPT >= v4.19.0`). In published **`0.1.0`** (`FastGPT v4.18.x`), `prompt.isPending()`, `prompt.interruptId()`, and `.interruptId(...)` do not exist; see the [`0.1.0` guide](https://doc.fastgpt.io/openapi/sdk/java).

```java
import cn.fastgpt.sdk.interactive.ReplyUserSelectParams;
import cn.fastgpt.sdk.sse.ChatSseEvent;
import cn.fastgpt.sdk.sse.ChatStream;

try (ChatStream stream = client.chat().completionsV2Stream(params)) {
  for (ChatSseEvent event : stream) {
    if (event instanceof ChatSseEvent.Answer ans) {
      System.out.print(ans.textDelta());
    }
  }
  var summary = stream.finalResult();
  var prompt = client.chat().interactive().extractInteractive(summary);
  if (prompt != null && prompt.isPending() && prompt.isUserSelect()) {
    var resumed = client.chat().interactive().replyUserSelect(
        ReplyUserSelectParams.builder()
            .chatId("session-1")
            .value(prompt.userSelect().userSelectOptions().get(0).value())
            .interruptId(prompt.interruptId())
            .build());
    System.out.println(resumed.choices().get(0).message().content().text());
  }
}
```

### Auto-Pagination (Offset & Cursor)

```java
import cn.fastgpt.sdk.generated.models.AppsLogsSearchParams;
import cn.fastgpt.sdk.generated.models.DatasetsListParams;
import cn.fastgpt.sdk.pagination.PagerOptions;

for (var ds : client.datasets().listAutoPaging(
    DatasetsListParams.builder().build(),
    PagerOptions.builder().pageSize(20).maxItems(100).build())) {
  System.out.println(ds.name());
}

client.apps().logs().searchAutoPaging(
    AppsLogsSearchParams.builder().dateStart("2026-01-01").dateEnd("2026-01-31").build())
    .stream()
    .forEach(log -> System.out.println(log.title()));
```

### Multipart Uploads & Binary Downloads

```java
import cn.fastgpt.sdk.BinaryStream;
import cn.fastgpt.sdk.FileUpload;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsBatchDownloadParams;
import cn.fastgpt.sdk.generated.models.DatasetsCollectionsCreateByLocalFileParams;
import java.nio.file.Path;
import java.util.List;

var uploaded = client.datasets().collections().createByLocalFile(
    DatasetsCollectionsCreateByLocalFileParams.builder()
        .datasetId("ds_1")
        .file(FileUpload.ofPath(Path.of("docs/guide.md")))
        .parentIdNull() // explicit JSON null
        .build());

try (BinaryStream archive = client.datasets().collections().batchDownload(
    DatasetsCollectionsBatchDownloadParams.builder()
        .ticket("download-ticket-123")
        .build())) {
  archive.writeTo(Path.of("export.zip"));
}
```

### Error Handling & Secret Redaction

All SDK failures extend `cn.fastgpt.sdk.errors.FastGPTException` (`RuntimeException`) with redacted URLs, messages, and cause chains:
- `FastGPTAuthException` (`401` / `403` / missing API key)
- `FastGPTBadRequestException` (`400` / `422`)
- `FastGPTNotFoundException` (`404`)
- `FastGPTConflictException` (`409`, including `ChatGeneratingConflictData`)
- `FastGPTRateLimitException` (`429`)
- `FastGPTServerException` (`5xx`)
- `FastGPTTimeoutException` / `FastGPTNetworkException` / `FastGPTAbortedException`

## Development & Publishing (Maven Central)

```bash
# Regenerate IR & TS / Python / Go / Java generated files from repo root
pnpm sdk:gen

# Verify zero drift across all languages
pnpm sdk:check

# Build, test, generate Javadoc, and publish locally (~/.m2)
cd sdk/java
./gradlew clean check javadoc publishToMavenLocal

# Publish directly to Sonatype Maven Central Portal (requires signing + portal secrets)
./gradlew publishAllPublicationsToMavenCentralRepository --no-daemon
```

Required CI / Release Secrets for Maven Central (`CENTRAL_PORTAL`):
- `ORG_GRADLE_PROJECT_mavenCentralUsername` / `ORG_GRADLE_PROJECT_mavenCentralPassword`
- `ORG_GRADLE_PROJECT_signingInMemoryKey` / `ORG_GRADLE_PROJECT_signingInMemoryKeyPassword` (and optional `ORG_GRADLE_PROJECT_signingInMemoryKeyId`)
