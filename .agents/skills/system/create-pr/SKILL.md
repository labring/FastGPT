---
name: create-pr
description: 用户要求在 FastGPT 提交、创建或更新 GitHub PR，或显式调用 $create-pr 时使用。核对范围、对齐基线、验证最终改动、联动 pro 子模块，按实际 diff 和验证证据撰写并提交 PR。
---

# FastGPT 提交 PR 规范

## 触发与确认策略

主仓与 `pro` 均适用。目标明确、范围干净、无逻辑冲突或高风险异常时，按下文直接完成。遇到以下情况，**暂停写操作，说明具体差异和可选处理方式，待用户确认后再继续**。

- 目标仓库、base 分支或推送 remote 不明确，或 rebase 存在逻辑冲突。
- 工作区或提交历史混入额外改动，包括调试代码、无关重构、格式化、未跟踪文件和其他需求的提交。需求未涉及 `pro` 时，其脏改动或 gitlink 变化同样处理。
- 涉及未经明确确认的部署 `.yml` / `.yaml`，或命中 [AGENTS.md 的确认要求](../../../../AGENTS.md#开发约定)。

## 1. 核对目标与工作区代码范围

在修改 Git 历史或推送前，先建立完整的变更视图：

```bash
git status --short --untracked-files=all
git remote -v
git branch --show-current
git submodule status
```

1. **确认仓库与分支**：
   - 上游目标仓库默认是 `upstream`（`labring/FastGPT`），目标 base 分支默认是 `main`；用户明确指定其他仓库或维护分支时以其为准。
   - 不得直接在 `main`（或目标 base 分支）上开发推送；若改动落在 `main` 上，先切出语义化工作分支。
   - 推送分支到已确认的可写个人 fork（通常为 `origin`）或指定 remote，严禁直接推送 `upstream/main`。
2. **核查全部变更范围**：
   - 拉取最新目标基线（默认 `git fetch upstream main`）。逐文件核对未暂存、已暂存和未跟踪内容（`git diff`、`git diff --cached`、`git status`），以及 `git log --oneline <merge-base>..HEAD`、`git diff --name-status <merge-base>..HEAD`。
   - 对额外改动、未确认的部署配置或过大混杂范围，列出路径与摘要，确认剔除、拆分或纳入的范围。不得静默带入或擅自用 `reset` / `checkout` 丢弃用户现场。
   - 仅引用[前置规则](../pr-review/references/pre-rules.md)的判定条件核对版本文档、需求和单一目标，不执行审查发布或关闭操作。独立需求分开提交 PR。跨层大改动有独立合入边界时主动建议拆分，同一目标的必要配套和机械改动可一并提交。多个 PR 改同一批文件时按依赖串行提审，前一个合入后再 rebase 下一个。
   - 若修改了 `.github/workflows/`，同步检查 `.forgejo/workflows/` 是否已按 [ci-workflow-sync](../ci-workflow-sync/SKILL.md) 对齐。

## 2. Rebase `upstream/main` 与提交前验证

每次创建或更新 PR 前，将本次改动按逻辑整理提交，遵守 `.husky/pre-commit`（`lint-staged`），禁止用 `--no-verify` 跳过钩子。执行 `git rebase <目标基线>`（默认 `git rebase upstream/main`）。机械冲突须读完两侧上下文，确认语义不变后解决。接口、依赖、数据、权限、计费或默认值等语义分歧按上文暂停确认，禁止盲选 `ours` / `theirs`。

### 推送前验证

1. **核对最终范围**。通读 `git diff <目标基线>..HEAD`、涉及的 `pro` diff 和相关调用链，排除冲突标记和无关改动。复审时另对比上轮受审提交与当前 HEAD，按 [Review 迭代纪律](../../../code/root-cause-fix.md#review-迭代纪律)逐条核对必修项，清理失效代码、契约、测试和 i18n key。
2. **自检本轮增量**。对照[代码规范](../../../code/syntax.md)与 [ESLint](../../../../eslint.config.mjs) 核对导入分层、独立参数不超过 2 个、禁止转导、共享 Zod/OpenAPI 契约、`unknown` 校验、服务端禁 `console.*`、i18n key 静态注册、索引显式声明与命名、DAL 边界外禁用 Model 或数据库驱动。确认新增导出有业务调用方，新增 helper、Hook、Schema、常量映射及测试夹具已检索并优先复用现有实现。
3. **运行检查**。在主仓根目录运行 `pnpm lint:diff --base <主仓基线>` 和 `pnpm typecheck:test --diff <主仓基线>`，按 [AGENTS.md 的测试要求](../../../../AGENTS.md#测试)执行局部测试、受影响应用的类型检查与跨仓核对。变更 `pro` 指针时按 [Pro CI](../../../../.github/workflows/test-fastgpt-pro.yaml) 对新旧指针运行 `pnpm lint:diff --git-root pro --two-dot --base <旧指针> --head <新指针> --redact-paths`，确认类型检查覆盖实际改动的测试及夹具。
4. **核验行为**。对照[行为验证](../../../../AGENTS.md#行为验证)逐项验证正常路径和反例。复审时先复测原问题，再针对修补新增的分支找反例。纯文档改动核对引用、示例与现行规则是否一致。

本次引入或加重的缺陷、规范违规、核心需求或关键风险缺测、验证失败，须在推送前修复并复验，不能移入「明确不考虑」。仅因环境受限无法实测时，按第 4 节说明缺口。需要远端 CI 或联调才能补验的，可先创建或更新草稿，关键验证通过前不得转为就绪。禁止用推断、替身结果或其他场景的通过记录冒充实测。

## 3. Pro 子模块联动检查与提交

第 1 节核对范围时检查 `pro` 的工作区、未推送提交及相对基线的 gitlink。指针未变且无需检查跨仓调用时，无需初始化。涉及共享契约时，即使指针未变也要核对对应提交的 `pro` 调用方，不能把空目录当作无引用。

本次需要修改 `pro` 或更新指针时，先在 `pro` 按第 1、2 节核对范围、对齐上游 `labring/fastgpt-pro`（默认 `main`）并验证，按第 4、5 节推送并创建或更新 Pro PR。主仓提交的 gitlink 必须精确指向**已推送到远端的 Pro 提交**。更新指针后再对主仓最终快照执行推送前验证。

## 4. 撰写高质量 PR 描述（核心要求）

标题遵循 Conventional Commits（`type(scope): 简明概括核心改动`）。正文默认中文，依据最终提交快照和实测结果撰写。小改动可简写，以下前五项必填，关联信息按需填写。禁止套话、占位符、仅罗列文件或复述最后一次提交。正文须独立说明需求，核实引用可访问，禁止引用未跟踪或未合入目标基线的本地文档。

```markdown
## 需求背景
- 说明业务场景、预期行为和影响范围。

## 问题说明
- 修复或优化写清触发条件、现象和根因。新功能写清当前限制。

## 解决方案
- 沿入口、核心处理、状态落点到消费者，说明改前与改后的行为、实现思路及关键取舍。有替代方案时说明选择依据。

## 边界情况
### 已考虑并处理
- 逐条说明关键边界的触发条件、处理方式和必须保留的行为。

### 明确不考虑（Out of Scope）
- 逐条写明不支持或推迟处理的场景及原因，包括经确认不修的意见、主动回退的前轮补丁与规则型改动的「明确不支持」清单。

## 验证情况
- 列出实际执行的命令与结果。对关键场景写明条件、操作、预期和实际观察值，附对应测试或可复现步骤。修复或优化注明单独撤回哪项改动、哪条断言如何失败。
- 用替身时注明覆盖到哪一层。界面验证把容器、视口、语言与触发方式对应到各自的尺寸、截图或交互结果，区分实际页面与独立组件。
- 列出未覆盖项、受限原因、影响、判断依据和补验方法，无缺口写「无」。

## 关联信息（按需）
- 关联 Issue：`Refs #xxx` / `Fixes #xxx`
- 主仓 / Pro PR 链接（联动改动拿到双方链接后及时补全互引）
- 设计/分析文档：`<相对路径>`
- 涉及持久化结构、公开 API/SDK、配置或环境变量、部署依赖或 `pro` 契约时，必须写明存量数据、滚动升级与回滚影响及所需升级动作。升级文档与 Compose/Helm 模板由版本发布时统一更新。
```

## 5. 推送与创建/更新 PR

1. **安全推送**：
   - Rebase 后若远端同名分支已有历史，使用 `git push --force-with-lease <push-remote> HEAD:<branch>`，严禁使用裸 `-f` / `--force`。
   - 新分支首次推送使用 `git push -u <push-remote> <branch>`。
2. **复用已有 PR 或新建 PR**：
   - 先按分支名查询，再核对来源仓库、所有者和目标分支，避免误改同名分支的 PR。下列 `<目标仓库>` 使用第 1 节确认的 `owner/repo`。
     ```bash
     gh pr list --repo "<目标仓库>" --head "<branch>" --state open --json number,url,headRepository,headRepositoryOwner,baseRefName
     ```
   - 已有匹配 PR 时，用 `gh pr edit <number> --repo <目标仓库> --title ... --body-file ...` 按最新完整 diff 刷新标题与正文。
   - 确认没有匹配 PR 时，用 `gh pr create --repo <目标仓库> --base <base-branch> --head "<head-owner>:<branch>" --title ... --body-file ...` 创建 PR。
   - 新建草稿用 `gh pr create --draft`。在授权范围内，待当前提交的关键验证通过、CI 全绿且 `pro` 指针一致后，才可用 `gh pr ready` 转正。
3. **交付汇报**：
   - 输出主仓库 PR 链接（及 Pro PR 链接如有）、目标分支与 rebase 基线 SHA、验证结果，以及需 Reviewer 重点关注的风险或待确认事项。
