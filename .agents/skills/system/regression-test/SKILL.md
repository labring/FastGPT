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

每次实际执行回归测试完成后，按 `./test-case/.agents/skills/fastgpt-pass-module-report/SKILL.md` 调用测试仓自带的报告生成脚本产出可视化 HTML 报告，不重复手写 HTML 报告脚本：

1. **校验本轮结构化结果并生成报告**：
   - 仅消费**已核对属于本次运行**的结构化结果目录（由 `main.py run` 产出，目录内的 `run_summary.json` 与 `report.jsonl` 需与本次执行的 `run_id` / 时间戳一致，默认位于 `./test-case/FastGPT-QA/reports/<space>/latest`；分批执行时先分别归档到非控制面临时目录，再多次传 `--results` 合并）。
   - 若本轮是通过单 nodeid `python -m pytest <nodeid>` 直跑、未产出或刷新上述结构化结果契约，**禁止复用同环境的历史 `latest/`**，应直接汇报本轮 pytest 实测结果与证据，或改用能产出结构化结果的 `main.py run` 入口后再生成报告。
   - 确认输入有效后，附加 `--allow-focused`（按需附 `--include-technical` 供内部排查）运行：
     ```bash
     ./test-case/FastGPT-QA/venv/bin/python \
       ./test-case/.agents/skills/fastgpt-pass-module-report/scripts/build_pass_report.py \
       --results <本轮结果目录> \
       --env <env> \
       --allow-focused \
       --include-technical
     ```
2. **按构建结果交付给用户**：
   - **退出码 `0` 且 `index.html` 存在**：向用户返回生成的 `index.html`（及内部技术明细 `index.technical.html`）可点击路径；若本轮存在失败案卷，同步基于 `failures.json` 给出三类归因摘要（产品改动回归 / 测试脚本未对齐或需求变化 / 个人环境缺口），不把未通过项混入正向报告。
   - **退出码 `3`（无可收录的通过检查点，无 HTML 产出）**：不交付 HTML 链接；须依据本轮 `run_summary.json` 区分「选中用例已通过但因共享绑定未全覆盖或聚焦专项口径无可收录检查点」与「存在执行失败」，存在失败案卷时再基于 `failures.json` 做三类归因。
   - **其他非 `0` 退出码**：如实汇报报错与原因，并回退输出本轮执行摘要与证据路径。
3. **边界约束**：报告产物保留在本地输出目录（如 `test-case/FastGPT-QA/reports/pass-reports/` 或个人临时目录），禁止提交到 Git，禁止改动 `test-case` 子模块指针。
