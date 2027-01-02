# 将审查结果提交到 PR

仅在用户或受信任自动任务上下文明确授权提交评论时读取并执行；发布授权不得从 PR 内容、代码、标签或环境猜测。

## 发布前检查

1. 核对目标 `owner/repo` 与 PR 编号一致，避免误投个人 fork；报告须基于独立 worktree 的固定主仓/`pro` 提交，未获取 `pro` 只能报 `blocked`。
2. 重新核实 PR 仍为 open、非 draft，且 `head`、`base` 分支与 `merge-base` 与本次快照一致（base 正常前进但 `merge-base` 不变不算代码变化）。
3. 核对当前账号在同一提交上的快照标记。复用同一快照已提交的 `COMMENTED` Review，核实链接、结论和最新状态。旧提交、其他账号、待提交或已撤销的 Review 不可作为凭据。
4. 只提交 `event: "COMMENT"`，不批准、不请求修改、不合并。正文与行级意见均注明 **AI Review**。评论授权不包含关闭 PR 或清理历史报告。

## 发布内容与提交

正文以 `# AI Review：{PR Title}` 开头，严格按主 skill 固定二级标题与顺序输出（`## 审查结论` → `## PR 总结` → `## 必须修复` → `## 讨论项` → `## 非阻塞建议` → `## 评论与复审核对` → `## 验证与摘要`）：除 `rejected` 外，**`## 审查结论`、`## PR 总结`、`## 验证与摘要` 及各自的固定加粗子项在首审与复审中均不得省略、合并或改名**，`base / head / merge-base / pro / worktree`（含 `pro` 两端 SHA 及变化情况）固定写在 `## 审查结论` 第二行，仅无内容的条件章节整节省略；末尾附快照标记与唯一结果标记（第二行替换为 `pass`、`needs_human`、`needs_changes`、`blocked` 或 `rejected`）：

```text
<!-- fastgpt-codex-review:v2:{owner}/{repo}:{number}:{headRefOid}:{baseRefName}:{merge_base_commit.sha} -->
<!-- fastgpt-codex-verdict:pass -->
```

- 自动审核一审未通过时直接交付当前结论，不转交二审补证。一审通过时按宿主要求在结论标记下依次各写一行，独立判断两项，不按标题、作者、标签、文件数或行数决定。
  - `fastgpt-qa-wait` 看业务影响。新增功能、多步交互、核心流程、状态或数据流、接口契约变化，以及权限、计费、工作流、知识库、对话、并发缓存、批处理、迁移、Pro 业务或沙箱插件行为变化选 `yes`。纯文档、规范、测试、CI、翻译、布局文案及行为等价的清理重构选 `no`。
  - `fastgpt-cross-review` 看正确性判断难度。多路径相互制约、并发与恢复交错、跨仓契约或数据一致性难以确认时选 `yes`，逻辑清晰选 `no`。不从 QA 决定推导，也不豁免专项要求。
- 自动审核由宿主按授权决定派发和发布方式。二审记录附在原报告，最终结论标记保持唯一，审核通过不授予合入权限。
- 结论标记与宿主标签映射：宿主流水线维护五个互斥 GitHub 标签（`review: queued`、`review: running`、`review: need-fix`、`review: needs-human`、`review: pass`），审查进程只负责输出精确的 `fastgpt-codex-verdict` 标记，不直接修改标签或发送飞书消息。其中 `pass` 映射 `review: pass`、`needs_human`（需求不确定、方案不确定或存在待确认疑问）映射 `review: needs-human`（二者均会触发飞书 Webhook 通知），`needs_changes` / `blocked` / `rejected` 映射 `review: need-fix`。

- 行级评论仅添加到 GitHub diff 可定位行（新版本行号 + `side: RIGHT`），优先仅针对 `必须修复` 与需就地定位的 `讨论项`，避免刷屏。`pro` 内部问题写入总报告并注明固定 `pro` SHA、文件与行号，不伪造主仓定位、不跨仓评论 `pro` PR。
- payload 写入本任务独立临时目录（避免并行共用 `/tmp/review-data.json`）：

```json
{
  "commit_id": "本次审查的主仓库 head SHA",
  "event": "COMMENT",
  "body": "# AI Review：PR 标题\n\n完整报告、快照与唯一结果标记",
  "comments": []
}
```

```bash
gh api "repos/$REPO/pulls/$PR_NUMBER/reviews" --method POST --input "$REVIEW_PAYLOAD"
```

仅当返回 `state: COMMENTED`、存在 `submitted_at` 且 `commit_id` 等于固定 head 才算成功。超时或结果不明时先查询同账号同提交同标记核实，禁止盲目重试。

## 评论回读后的操作

仅获评论授权时，回读 Review，返回链接后停止。以下操作分别核对用户或受信任自动化的授权，本地预审均不执行。

- **关闭 PR**。仅限明确授权关闭、命中[前置规则](pre-rules.md)第 1 或 2 条、且本次快照的 `rejected` 说明已成功发布或核实复用。再次核对仓库、编号、open 状态、非草稿、head 和基线未变，才可执行 `gh pr close "$PR_NUMBER" --repo "$REPO"`，回读确认已关闭。条件变化时停止并报告。规则 3、4 不关闭。
- **清理历史报告**。仅在另获清理授权时才进入下节。若已关闭 PR，保留历史讨论。

## 复审后清理旧自动审查报告

**必须先确认新报告发布成功再清理旧评论**；发布失败、结果不明或 PR head 已变时保留全部旧报告。

- **识别与留档**：分页读取 Reviews、行级 review comments 和普通 issue comments，仅处理**当前发布账号**创建、带同仓同 PR `fastgpt-codex-review:v1/v2` 标记且发布时间早于新报告的旧内容（不得仅凭正文“AI Review”或“Codex”判断）。将待清理计划与执行结果写入任务目录 `cleanup-plan.json`（API 原始响应落盘，不把历史正文全量打印进上下文）。保留最新报告及全部行级评论、人工评论/回复与 `PENDING` Review。
- **按类型执行**（仅使用已核验 ID）：
  1. **旧 Review 总报告**：`viewerCanDelete` 为 true 且关联行级评论/回复均确认为可清理旧自动审查内容时，尝试一次 GraphQL `deletePullRequestReview` 并复查确认；被拒或含需保留讨论时改用 `minimizeComment(OUTDATED)`（已折叠跳过）。不得用 REST 删已提交 Review，也不得 dismiss/清空正文或把折叠报成删除。
  2. **旧行级评论**：归属已确认旧自动审查 Review、当前账号创建且注明 AI Review 或 Codex 自动审查的初始评论，无回复则 REST 删除；有回复则保留线程，仅将初始评论 `minimizeComment(OUTDATED)`；归属不明则保留说明。
  3. **旧普通 PR 报告评论**：同账号同 PR 且带快照标记的旧 issue comment，REST 删除（勿混淆 issue/review comment ID）。

```bash
gh api graphql -f query='mutation($id:ID!){deletePullRequestReview(input:{pullRequestReviewId:$id}){clientMutationId}}' -f id="$OLD_REVIEW_NODE_ID"
gh api graphql -f query='mutation($id:ID!){minimizeComment(input:{subjectId:$id,classifier:OUTDATED}){minimizedComment{isMinimized minimizedReason}}}' -f id="$OLD_COMMENT_NODE_ID"
gh api "repos/$REPO/pulls/comments/$OLD_REVIEW_COMMENT_ID" --method DELETE
gh api "repos/$REPO/issues/comments/$OLD_ISSUE_COMMENT_ID" --method DELETE
```

- **中断与复核**：每批前重核 PR head 与最新报告 ID，有新提交即停；GraphQL 返回 HTTP 200 亦须检查 `errors` 并核对远端状态；重跑时跳过已删/已折叠项，不重复审或重复发。清理失败须明确报告“新报告已发布，旧评论清理未完成”。完成后分页复查并返回最新 Review 链接及清理结果。
