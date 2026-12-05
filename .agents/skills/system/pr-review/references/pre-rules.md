# PR 审查前置硬性规则

在拉取全量讨论、安装依赖、运行测试或展开代码深审**之前**，先对照 PR 变更清单逐条核对本前置规则。任一条命中时立即中止后续审查，并按当前执行模式的授权边界处置。

---

## 规则 1：不允许修改超过 1 个月前的版本文档（命中直接关闭 PR）

### 适用范围

- **受控文件路径**：`document/content/self-host/upgrading/` 下的具体版本更新文档（即各版本系列目录 `4-12/`、`4-13/`、`4-14/`、`4-15/`、`4-16/`、`4-17/`、`4-18/` 等或后续系列下的 `<version>.mdx` / `<version>.en.mdx`，以及 `outdated/` 下的历史版本文档）。
- **受控变更类型**：对已存在版本文档的修改（`M`）、删除（`D`）或重命名（`R`）。
- **排除路径（不触发本拦截）**：
  - 通用说明与时间轴文档：`upgrade-instruction.mdx` / `upgrade-instruction.en.mdx`、`version-timeline.mdx` / `version-timeline.en.mdx`、`mongodb-8.mdx` / `mongodb-8.en.mdx`；
  - 目录导航文件：任意层级的 `meta.json` / `meta.en.json`；
  - 新版本文档的新增（`A`，基线不存在该文件）。

### “超过 1 个月前”的判定标准

必须以**基线快照（`$MERGE_BASE`，或未建 worktree 时从目标分支 `$BASE_SHA`）**中的文件为准，**严禁信任 PR 自身修改后的 `releaseTime` 或标签**（防止 PR 通过篡改日期绕过检查）：

1. 运行 `git diff --name-status "$MERGE_BASE" "$HEAD_SHA"`（或读取 GitHub PR `files` 元数据的 `status` / `previous_filename`），筛出受控路径上的 `M` / `D` / `R` 文件（重命名取原路径）。
2. 对每个命中路径读取基线文件内容（`git show "$MERGE_BASE:<path>"`；若 `.en.mdx` 缺少 `releaseTime`，同步读取同目录同版本中文 `.mdx`）：
   - **归档/废弃版本**：位于 `document/content/self-host/upgrading/outdated/` 下，或基线 frontmatter 含 `deprecated: true` → **直接判定超过 1 个月（命中）**。
   - **未发布开发态版本**：基线无 `releaseTime` 且 `upgradeTags`（或 frontmatter）含 `开发中` / `In dev` / `进行中` / `In progress` → **属于开发态版本文档，放行**。
   - **已标注发布日期的版本**：解析基线 frontmatter 中的 `releaseTime: 'YYYY-MM-DD'`（记为 `R`），按北京时间（`Asia/Shanghai`）当天日期 `T` 计算「`T` 减去 1 个自然月」的截止日期 `C`（跨月末按目标月最后一天对齐，例如 `2026-12-05` 对应 `C = 2026-11-05`，`2026-03-31` 对应 `C = 2026-02-28`）。**若 `R < C`（例如 `2026-12-05` 时 `2026-11-04` 及更早日期），判定超过 1 个月（命中）**。
   - **兜底核对**：既无 `releaseTime` 也无开发态标记的既有版本文档，取基线最近提交日期 `git log -1 --format=%cs "$MERGE_BASE" -- <path>` 与 `C` 比较；早于 `C` 则判定命中，无法确认时不得误关。

### 命中后的处置动作

| 执行模式 | 处置方式 |
| --- | --- |
| **本地推前预审 / 未授权远端写操作的只读模式** | **严禁关闭远端 PR 或发远端评论**。立即停止后续代码审查，直接输出 `rejected` 结论，列明命中的历史版本文档、基线 `releaseTime` 与判定依据，提示禁止修改超 1 个月版本文档、应关闭该 PR。 |
| **已明确授权远端发布与关闭的 PR 审查模式（含受信任自动任务）** | 立即停止后续深度审查（不运行依赖安装与测试）。在确认 PR 仍为 `OPEN` 后：<br>1. 按 [评论发布规则](publishing.md) 提交说明硬性规则命中的 `COMMENT` Review（使用 `<!-- fastgpt-codex-verdict:rejected -->`，在正文中列明命中的文件、基线 `releaseTime` 与截止日期 `C`）；<br>2. 确认该 Review 已成功提交（`state: COMMENTED`）后，立即执行 `gh pr close "$PR_NUMBER" --repo "$REPO"` 关闭该 PR；<br>3. 若需清理同 PR 早先自动审查报告，仍按 [评论发布规则](publishing.md) 执行清理并报告 Review 链接与关闭状态。 |
