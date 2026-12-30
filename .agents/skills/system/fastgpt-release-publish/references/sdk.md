# 四语言 SDK 同步发布

仅在已委托同步发布四语言 SDK 时执行。以下版本号和接口迁移仅为示例，按本次实际差异和兼容范围核对，不提前覆盖 `latest`。

1. **统一升级四语言包版本号与源码常量（零遗漏）**：
   - **TypeScript**：`sdk/client/package.json`（`version`）与 `sdk/client/src/core/baseClient.ts`（`SDK_VERSION`）；
   - **Python**：`sdk/python/pyproject.toml`（`version`）、`sdk/python/src/fastgpt_sdk/_version.py`（`SDK_VERSION`）与 `sdk/python/uv.lock`（对应包版本行）；
   - **Go**：`sdk/go/version.go`（`Version`）与 **`sdk/go/spec_test.go` 版本断言**（硬编码断言须同步更新）；
   - **Java**：`sdk/java/gradle.properties`（`VERSION_NAME`）与 `sdk/java/src/main/java/cn/fastgpt/sdk/FastGPTVersion.java`（`VERSION`）。
2. **同步切换官网 SDK 文档与 README 至新版本**：
   - 更新 `document/content/openapi/sdk/{typescript,python,go,java}.{mdx,en.mdx}`：安装版本号切至新版本（如 `0.2.0`），清除 `unwrap*` 等废弃旧示例，补齐扁平交互与 `interruptId` 写法，并核对顶部兼容提示 `<Alert>`；
   - 更新 `document/content/openapi/interactive-and-variables.{mdx,en.mdx}`：SSE 帧示例补全 `interruptId` / `status`，恢复请求补齐可选 `interruptId` 说明；
   - 更新 `document/content/openapi/sdk/migration.{mdx,en.mdx}`：在 frontmatter 补填 `releaseTime: 'YYYY-MM-DD'`（中英文一致），移除“将随 v4.19.0 同步发布”等待发版措辞；
   - 更新 4 份 `sdk/{client,python,go,java}/README.md`：将安装命令切换至新版本（如 `0.2.0`），同时保留“服务端仍在 `v4.18.x` 请锁定 `0.1.0`”的兼容提示。
3. **发版前全量门禁校验**：
   - 执行 `pnpm sdk:check` 确认 OpenAPI IR 与四语言生成物零漂移；
   - 运行四语言全部单测与类型检查（`pnpm sdk:test` / TS `typecheck` / Python `pytest` / Go `go test -race ./...` / Java `./gradlew clean check javadoc`）；
   - 运行官网文档全量校验（`pnpm --dir document check:docs`、`pnpm --dir document test:checks`、改动的 MDX 执行 `prettier --check` 与 `textlint`、`pnpm --dir document build`），确认英文文档零中文字符且 `/openapi/sdk/migration.md` 与 `/en/openapi/sdk/migration.md` 输出干净。
4. **在同一 `main` 合入提交上逐个单独推送 4 个 Tag 并验收四端上线**：
   - 在已合入版本号更新的同一 `upstream/main` 提交上创建 4 个 Tag（`sdk-ts-v<ver>`、`sdk-python-v<ver>`、`sdk-go-v<ver>`、`sdk-java-v<ver>`）。**注意：GitHub Actions 规定单次 `git push` 超过 3 个 Tag 时不会触发 `push` 事件**，必须对每个 Tag **单独执行推送**以分别触发 `.github/workflows/publish-sdks.yml` 对应发布任务：
     ```bash
     git push upstream "sdk-ts-v<ver>"
     git push upstream "sdk-python-v<ver>"
     git push upstream "sdk-go-v<ver>"
     git push upstream "sdk-java-v<ver>"
     ```
   - 逐项确认 `.github/workflows/publish-sdks.yml` 四个发布任务均已触发并成功执行，核验四端制品均已上线且可安装：npm（`@fastgpt/sdk@<ver>`）、PyPI（`fastgpt-sdk==<ver>`）、Go（`github.com/fastgpt-apps/fastgpt-go@v<ver>` 镜像仓 Tag 及 `pkg.go.dev` 索引）、Maven Central（`io.github.fastgpt-apps:fastgpt-sdk:<ver>`）。
