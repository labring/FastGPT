---
name: regression-test
disable-model-invocation: true
description: 仅在 FastGPT 内部开发者显式调用 `$regression-test` 或 `/regression-test` 时触发（禁止自动或隐式触发）。用于初始化/同步私有 `test-case` 子模块、分析改动影响面，并在个人本地或个人远程环境运行跨功能回归测试；无 `fastgpt-apps/fastgpt-test` 访问权限的社区/开源贡献者请勿触发，继续使用 `pnpm test` 与 `.agents/test/`。
---

# 内部跨功能回归入口（`test-case`）

## 适用范围与边界

- **仅限显式调用**：本 skill 仅供 FastGPT 内部开发团队通过 `$regression-test` 或 `/regression-test` 显式触发，禁止在日常开发或 `pnpm test` 流程中隐式触发。
- **与 `.agents/test/` 分工**：`.agents/test/` 继续用于单个需求的验收用例；`test-case/` 负责跨功能影响分析与回归。
- **环境红线**：仅允许在**个人本地**（`pnpm dev` / 本地 Docker）或**个人非共享远程环境**执行，严禁触碰 QA 共享环境。
- **主仓 PR 约束**：`test-case` 子模块指针变更不得带入主仓普通 PR（CI `Check test-case pointer` 会拦截，仅 QA 发版 `chore(test-case):` PR 例外）。

## Step 0：权限预检与子模块就绪

1. 无论 `./test-case/` 是否已初始化，先执行非交互权限探针（不修改 git 配置、不等待输入）：
   ```bash
   url=$(git config --file .gitmodules --get submodule.test-case.url)
   GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code "$url" HEAD >/dev/null 2>&1
   ```
2. **探针失败（非 0 退出）**：立即停止并告知用户「当前无法访问测试仓 `fastgpt-apps/fastgpt-test`（可能缺少私有仓库访问权限，或存在网络/认证异常）；本能力仅限 FastGPT 内部团队，开源/社区开发者请继续使用 `pnpm test` 与 `.agents/test/`」，不要重试或修改 git 配置。
3. **探针成功**：检查 `./test-case/.agents/skills/fastgpt-dev-regression/SKILL.md` 是否存在且包含 `## 运行模式识别`；若已满足，直接进入 Step 1；否则按当前分支基线拉取子模块后进入 Step 1：
   - 基于 `main` 的开发分支：`git submodule update --init --remote -- test-case`
   - `v*.x` 发布分支：`git submodule update --init -- test-case`

## Step 1：委托执行

读取并严格按 `./test-case/.agents/skills/fastgpt-dev-regression/SKILL.md` 执行后续全部流程（包括首次初始化、版本对齐、`skip-worktree` 防误提交、本地/远程环境探查、按 diff 选例、聚焦回归执行与失败初查）。

## Step 2：生成可视化 HTML 报告

每次实际执行回归测试完成后，直接按 `./test-case/.agents/skills/fastgpt-pass-module-report/SKILL.md` 调用测试仓自带的报告生成脚本产出可视化 HTML 报告，不重复手写 HTML 报告脚本：

1. **生成报告**：基于本次运行结果目录（默认 `./test-case/FastGPT-QA/reports/<space>/latest`；分批执行时可先归档到非控制面临时目录并多次传 `--results` 合并），附加 `--allow-focused`（按需附 `--include-technical` 供内部排查）：
   ```bash
   ./test-case/FastGPT-QA/venv/bin/python \
     ./test-case/.agents/skills/fastgpt-pass-module-report/scripts/build_pass_report.py \
     --results <结果目录> \
     --env <env> \
     --allow-focused \
     --include-technical
   ```
2. **交付给用户**：向用户返回生成的 `index.html`（及内部技术明细 `index.technical.html`）可点击路径；若本次运行存在失败用例（或全部失败导致退出码 `3` 无通过检查点可收录），同步基于 `failures.json` 给出三类归因摘要（产品改动回归 / 测试脚本未对齐或需求变化 / 个人环境缺口），不把未通过项混入正向报告。
3. **边界约束**：报告产物保留在本地输出目录（如 `test-case/FastGPT-QA/reports/pass-reports/` 或个人临时目录），禁止提交到 Git，禁止改动 `test-case` 子模块指针。
