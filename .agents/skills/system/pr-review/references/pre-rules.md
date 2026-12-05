# PR 前置硬性规则

安装依赖和进入代码深审前，结合 `$MERGE_BASE..$HEAD_SHA` 改动清单、PR 描述与全量评论逐条核验；命中任一条立即中止后续审查。只读/本地预审模式严禁写远端。

## 1. 禁止修改超过 1 个月前的版本文档（`rejected` + 关闭 PR）

- **范围**：`document/content/self-host/upgrading/` 下具体版本文档（`<系列>/<版本>[.en].mdx`、`outdated/*.mdx`）的修改/删除/重命名（`M/D/R`）；排除通用说明、`meta[.en].json`、新增文档（`A`）及未发布开发态（无 `releaseTime` 且含 `开发中`/`In dev`/`进行中`）。
- **判定（以 `$MERGE_BASE` 基线为准）**：位于 `outdated/`、含 `deprecated: true`，或基线 `releaseTime` 早于当前北京时间 1 个自然月前（`.en.mdx` 缺 `releaseTime` 时对照同版本中文 `.mdx`）。
- **处置**：输出 `rejected` 并列出命中文件与发布日期；授权远端模式按 [评论发布规则](publishing.md) 先发说明 `COMMENT` Review（`verdict: rejected`），再执行 `gh pr close "$PR_NUMBER" --repo "$REPO"`。

## 2. 需求必须清晰明确（`rejected`，不关闭 PR）

- **判定**：结合 PR 描述、可访问的关联 issue/文档与评论澄清，须明确回答 ① **问题/目标**（修复类含现象或复现条件）② **预期行为** ③ **影响范围**；缺关键要素或所依赖文档/链接不可访问即命中，**不进入代码审查、不反推需求**（版本号 bump 等显而易见的发布杂务在正文写清目标与范围即可，无需凑字数）。
- **处置**：输出 `rejected` 并列出缺失要素或不可访问链接，待作者补充后复审；授权远端模式按 [评论发布规则](publishing.md) 仅发说明 `COMMENT` Review（`verdict: rejected`），**不关闭 PR**。
- **典型 Bad Case**：
  - **正文空白 / 仅留分支名标题**：如仅填 `Fix/langfuse report fields` 或 `Feat/user syncsource field` 且正文为空，既无问题与预期说明，后续追加改动时审查只能从 diff 反推意图。
  - **范围依赖不可访问文档**：如正文将迁移范围归于某路线图路径（未合入主干/已 404 的设计文档或无权限外部链接），且正文未自包含说明范围与预期，审查无法核验验收边界。
  - **只写笼统结论或代码片段**：如仅写一句“修复 xxx 白屏”配一行条件判断，未说明触发入口、预期行为与影响范围，无法判断修复是否遗漏分支或影响其他交互。
