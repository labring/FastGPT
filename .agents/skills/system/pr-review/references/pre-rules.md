# PR 前置硬性规则

进入需求细审、安装依赖和代码深审前，先按 `$MERGE_BASE..$HEAD_SHA` 改动清单检查以下规则；命中任一条立即中止后续审查。

1. **禁止修改超过 1 个月前的版本文档（命中直接关闭）**
   - **范围**：`document/content/self-host/upgrading/` 下具体版本文档（`<系列>/<版本>[.en].mdx`、`outdated/*.mdx`）的修改/删除/重命名（`M/D/R`）；排除通用说明、`meta[.en].json`、新增文档（`A`）及未发布开发态（无 `releaseTime` 且含 `开发中`/`In dev`/`进行中`）。
   - **判定（以 `$MERGE_BASE` 基线为准）**：位于 `outdated/`、含 `deprecated: true`，或基线 `releaseTime` 早于当前北京时间 1 个自然月前（`.en.mdx` 缺 `releaseTime` 时对照同版本中文 `.mdx`）。
   - **处置**：只读/本地预审模式直接输出 `rejected` 并列出命中文件与日期（严禁写远端）；已授权远端处置时，按 [评论发布规则](publishing.md) 先发说明 `COMMENT` Review（`verdict: rejected`），再执行 `gh pr close "$PR_NUMBER" --repo "$REPO"`。
