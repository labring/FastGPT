---
name: release-version
description: 仅在用户明确调用或要求发布 FastGPT 新版本（release）时触发，必须由用户输入目标版本号（如 v4.17.6 或 4.17.6）。负责发布前全项核查（Pro 联动 PR 与子模块对齐、package.json 版本号、伴生镜像兼容性、升级脚本与配置变更、中英文发布文档完整性、CI 状态）、提交并合入版本号 PR、创建含完整功能清单与贡献者清单的 GitHub Release、监听主/商业版镜像构建成功后向 main 提交文档（含 releaseTime）与部署模板 YAML 更新 PR，并在测试环境逐一验证全部部署模板与实际运行链路。
---

# FastGPT 版本发布（Release Version）

标准化执行 FastGPT 版本发布全链路：**发布前核查 → 目标分支更新版本号 → 创建 GitHub Release 并监听镜像构建成功 → 向 `main` 提交发布文档与部署模板 PR → 测试环境全模板部署与实际运行验收**。

**必须由用户明确提供目标版本号。未提供时先询问并等待答复，不得自行推测下一版本号，也不得在存在未解决阻断项时打 tag 或创建 Release。**

调用示例：

```text
$release-version v4.17.6
使用 release-version 发布 4.17.6，检查文档并提交 yml 和文档变更 PR
```

## 1. 解析版本与固定发布上下文

1. **标准化版本号**：支持 `v4.17.6`、`4.17.6` 或 `4176` 输入，统一解析为：
   - 标签名：`tag_name = vX.Y.Z`（例如 `v4.17.6`）
   - 包版本号：`pkg_version = X.Y.Z`（例如 `4.17.6`）
   - 维护分支名：`maint_branch = vX.Y.x`（例如 `v4.17.x`）
   - 文档路径：`document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx` 与 `<XYZ>.en.mdx`（通过已有目录和 frontmatter 交叉确认，不硬拆多位数补丁号）
2. **确认目标仓库与发布分支**：
   - 优先确认官方上游 remote `upstream`（`labring/FastGPT`）与个人可写 fork `origin`，刷新 `main`、维护分支和 tags：
     ```bash
     git fetch upstream main --tags
     git ls-remote --heads upstream "refs/heads/${maint_branch}"
     ```
   - **维护补丁版**（如 `v4.17.6`）：若远端已存在 `upstream/vX.Y.x`，目标发布分支为 `vX.Y.x`。
   - **新次版本**（如 `v4.18.0`）：若尚无 `upstream/vX.Y.x`，需先向用户确认是从 `upstream/main` 切出新维护分支 `vX.Y.x` 还是直接以 `main` 发布。
3. **定位上一正式版本**：在目标发布提交 `upstream/${target_branch}` 的可达历史中，按语义版本筛选严格低于 `vX.Y.Z` 且满足正式版格式（`^v[0-9]+\.[0-9]+\.[0-9]+$`，排除 `alpha` / `beta` / `rc` 等预发布 tag）的最近正式发布 tag 作为唯一基线 `prev_tag`，供第 2 节提交审计、Pro 子模块比对与第 4 节 `releases/generate-notes` 统一复用：
   ```bash
   prev_tag=$(
     git tag --merged "upstream/${target_branch}" --sort=-v:refname \
       | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
       | awk -v cur="${tag_name}" '
           BEGIN { sub(/^v/, "", cur); split(cur, c, ".") }
           {
             t = $0; sub(/^v/, "", t); split(t, a, ".");
             if ((a[1]+0 < c[1]+0) ||
                 (a[1]+0 == c[1]+0 && a[2]+0 < c[2]+0) ||
                 (a[1]+0 == c[1]+0 && a[2]+0 == c[2]+0 && a[3]+0 < c[3]+0)) {
               print $0; exit
             }
           }'
   )
   git ls-remote --tags upstream "refs/tags/${tag_name}"
   ```
   （若目标发布分支已包含更高版本或需与 `deploy/version/<dir>/args.json` 当前线上镜像对比残留旧版本，部署目录残留检索以更新前 `args.json` 的 `tags.fastgpt` 为准；若远端已存在 `refs/tags/${tag_name}`，立即停止并报告，不得覆盖历史 tag。）
4. **确认部署 YAML 修改授权**：遵守 `AGENTS.md`，修改任何部署相关 `.yml` / `.yaml` 文件前必须获得用户明确确认。若用户发起本次发布时尚未授权修改部署 YAML，在阶段四编辑 `deploy/` 前先向用户确认。

## 2. 发布前全项核查（Pre-flight Audit）

执行以下 7 项只读核查并汇总结果。**若发现任一阻断项（带「阻断」标记），必须先向用户汇报具体证据并暂停，待解决或用户明确决策后再进入发版操作。**

### 检查 1：Pro 联动 PR 与子模块对齐（阻断）

1. 列出主仓本次发布范围内的全部已合入提交与关联 PR：
   ```bash
   git log --oneline "${prev_tag}..upstream/${target_branch}"
   ```
2. 核对 `pro` 子模块基线与目标指针：
   ```bash
   pro_old=$(git ls-tree "${prev_tag}" pro | awk '{print $3}')
   pro_new=$(git ls-tree "upstream/${target_branch}" pro | awk '{print $3}')
   ```
3. 检查 `labring/fastgpt-pro` 的未合入 PR 与目标 Pro 分支 tip（维护线对应 `vX.Y.x`，主线对应 `main`）：
   ```bash
   gh pr list --repo labring/fastgpt-pro --state open --limit 50 \
     --json number,title,baseRefName,headRefName,body,url
   gh api "repos/labring/fastgpt-pro/git/ref/heads/${pro_target_branch}" --jq '.object.sha'
   ```
4. **必须核查两类问题**：
   - **主仓已合入但 Pro 未合入**：排查主仓本批 PR（尤其是改动 `packages/global`、`packages/service`、`/proApi/*`、共享契约、权限/计费/SSO/同步等模块，或在 PR 描述/评论中引用 `fastgpt-pro` 的 PR），确认是否存在对应 Pro PR 仍为 `OPEN`、或已合入 `pro/main` 但未回补到 `pro/${pro_target_branch}` 的情况。发现即阻断。
   - **Pro 子模块指针未同步**：若 `pro_new` 落后于 `fastgpt-pro/${pro_target_branch}` 的远端 tip，或维护分支 `.gitmodules` 中 `submodule.pro.branch` 未指向对应维护分支，须先同步 `pro` gitlink（维护分支可参考 `$fastgpt-backport-pr` 规则）并验证后再继续。
5. 读取 `pro` 在 `${pro_old}..${pro_new}` 间的实际提交记录（`git -C pro log --oneline ${pro_old}..${pro_new}`），用于后续文档完整性核查。

### 检查 2：`package.json` 版本号检查

- 检查目标发布分支上的 `projects/app/package.json` 中 `"version"` 字段：
  ```bash
  git show "upstream/${target_branch}:projects/app/package.json" | head -n 10
  ```
- 若尚未更新为 `${pkg_version}`，标记在阶段 3 中通过独立版本 bump PR 完成更新；禁止在 `"version"` 仍为旧版本号时创建 Release tag。
- 若本轮同步发布了同仓库其他独立包或服务，一并核对对应 `package.json` 版本号。

### 检查 3：伴生镜像与跨服务运行态兼容性（阻断）

- 审查 `${prev_tag}..upstream/${target_branch}` 与 `${pro_old}..${pro_new}` 中涉及外部/伴生服务的接口调用、配置项或协议变更（例如 `fastgpt-sso-service`、`fastgpt-plugin`、`fastgpt-code-sandbox`、`fastgpt-agent-sandbox*`、`aiproxy`、`opensandbox`）。
- 若代码新增了对伴生服务新接口或新版本镜像的硬依赖，核查对应镜像（如 GHCR 最新发布时间与 tag）是否已构建发布且包含该能力：
  - 若伴生镜像尚未发布且缺乏降级兼容，**立即阻断发布**并向用户说明缺失项与兼容风险；
  - 若需要用户同步升级某伴生镜像，记录准确的新 tag，供文档「镜像更新」与 `deploy/version/<dir>/args.json` 同步更新。

### 检查 4：系统升级脚本、数据库与配置变更核查

- 检查 `projects/app/src/migration/tasks/` 在本发布范围内是否有新增或修改的迁移脚本，核对自动执行与手动触发（`manual: true`）属性、前置依赖及失败重试边界。
- 检查是否涉及新增/废弃环境变量、默认值变化、数据库索引变更或破坏性 API/行为兼容影响，确保与发布文档「重要说明」「升级指南」一致。
- 运行 `pnpm --silent db:ob:inspect -- --gaps` 按 [扫描结果与销项协议](../oceanbase-adapt/SKILL.md#扫描结果与销项协议) 核查完整性及适配缺口。OB GA 前仅盘点汇总不阻断；首个 OB GA 发版时同步将已发布迁移 SHA-256 冻结至 `FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS`；OB GA 后涉及核心链路、权限或计费的未适配缺口默认阻断发版（除非发布文档明确声明暂不支持且入口已 fail-closed）。

### 检查 5：中英文发布文档完整性核查

- 在 `upstream/main` 上读取目标版本的中文与英文文档（`document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx`、`<XYZ>.en.mdx`）及同目录 `meta.json` / `meta.en.json`。
- 逐条对照主仓 `${prev_tag}..upstream/${target_branch}` 与 `pro` `${pro_old}..${pro_new}` 的全部真实代码变更，核验：
  1. 所有用户可感知的新增、优化、修复及升级动作是否已完整记录且无虚构。安全修复按[版本文档的统一表述](../../doc/fastgpt-release-docs/SKILL.md#安全修复统一表述)核对，合并为一条即视为完整；
  2. 无用户感知的内部杂项（测试、`.agents/skills/`、内部脚本等）未混入；
  3. 中英文内容、条目数量与顺序一致，且保留人工编辑决策；
  4. `meta.json` / `meta.en.json` 已包含该版本页面。
- 若文档缺失或遗漏重要内容，调用 `$fastgpt-release-docs`（先补全中文再调用 `$doc-i18n` 同步英文）。

### 检查 6：目标分支 CI 与待合入阻塞 PR 核查（阻断）

- 检查 `labring/FastGPT` 指向 `${target_branch}` 的 `OPEN` PR，确认无遗漏待合入的本版本 PR（若有用户已指定待合入的 PR，先确认状态并合入）。
- 检查 `${target_branch}` 最新 commit 与最近合入 PR 的 CI 状态：
  - 维护分支（如 `v4.17.x`）若触发了 `main` 分支的 `pull_request_target` 工作流（例如 `Test FastGPT-pro/test` 跑高版本 DAL 守卫测试导致误报失败），须在本地初始化对应版本 `pro` 子模块并运行受影响单测与 `typecheck` 交叉核验通过后，方可判定非真实故障。

### 检查 7：发布时间与最新稳定版归属确认

- 确认发布日期 `YYYY-MM-DD`（默认取当前本地日期）。
- 确认本版本是否属于当前最高稳定主次版本线：
  - **是**（如 4.17 为当前稳定线时发布 `v4.17.6`）：GitHub Release 标记 `--latest`，部署模板更新 `deploy/version/main/args.json`。
  - **否**（历史维护线，如 `v4.16.x`）：GitHub Release 显式设置 `--latest=false`，部署模板仅更新对应 `deploy/version/vX.Y/args.json`。

## 3. 更新版本号并合入目标发布分支

当检查 2 确认 `projects/app/package.json` 的 `"version"` 尚未等于 `${pkg_version}` 时执行（已等于则跳过）：

1. 在独立临时 worktree 中基于最新 `upstream/${target_branch}` 创建分支 `chore/bump-app-version-${tag_name}`，避免污染当前工作区。
2. 仅将 `projects/app/package.json` 的 `"version"` 更新为 `"${pkg_version}"`，核对 `git diff` 仅此 1 行改动。
3. 正常通过仓库 `.husky/pre-commit` 提交（严禁 `--no-verify`），推送到 `origin`：
   ```bash
   git commit -m "chore: bump app version to ${pkg_version}"
   git push -u origin "chore/bump-app-version-${tag_name}" --force-with-lease
   ```
4. 向 `labring/FastGPT` 创建 base 为 `${target_branch}` 的 PR（标题 `chore: bump app version to ${pkg_version}`）并 squash 合入，随后清理临时 worktree 与临时分支。
5. 重新 `git fetch upstream "${target_branch}"`，确认 `upstream/${target_branch}` HEAD 已是该版本号提交。

## 4. 创建 GitHub Release 并监听镜像构建成功

1. 按第 7 节的 **GitHub Release 模板** 生成发布说明：
   - 前置「升级指南」（含 `### 镜像更新`、`### 重要与配置说明`、`### 升级脚本`）保持精简并链接至完整产品文档；严禁在「镜像更新」中写成带固定仓库域名的格式，也不列出带随机后缀的 `fastgpt-pro`。
   - **完整写入功能清单**：从版本中文文档完整纳入 `## 🚀 新增`、`## ⚙️ 优化` 与 `## 🐛 修复`（将文档站相对链接转为 `https://doc.fastgpt.cn/docs/...` 绝对地址）。
   - **必须附带完整贡献者清单**：直接复用第 1 节确定的可达正式版基线 `prev_tag`，通过 GitHub `releases/generate-notes` 接口生成 `## What's Changed`（含 PR 作者 `@` 提及）、`## New Contributors`（首次贡献者 `@` 提及）与 `Full Changelog`：
     ```bash
     gh api repos/labring/FastGPT/releases/generate-notes \
       -f tag_name="${tag_name}" \
       -f target_commitish="${target_branch}" \
       -f previous_tag_name="${prev_tag}" \
       --jq '.body'
     ```
     发布前检查生成内容。所有安全修复合并为「🐛 修复」下的一条「修复安全问题。」，不在其他章节重复。从自动生成的清单中移除相关 PR 标题、编号和链接，保留作者署名并去重。无安全修复时不添加该条目。

     （若正文与贡献者清单合并后超过 GitHub 125,000 字符上限，可省略末段「🛠️ 代码优化」以保全完整功能清单与贡献者清单。）
2. 基于 `upstream/${target_branch}` 创建正式 GitHub Release（自动创建并推送 tag `${tag_name}`）：
   ```bash
   gh release create "${tag_name}" \
     --repo labring/FastGPT \
     --target "${target_branch}" \
     --title "${tag_name}" \
     --notes-file <notes_file> \
     --latest # 历史维护线改为 --latest=false
   ```
3. 核查 GitHub Actions 触发情况并**持续监听直至两个镜像构建全部成功**：
   ```bash
   gh run list --repo labring/FastGPT --branch "${tag_name}" --limit 5 \
     --json workflowName,status,conclusion,url
   ```
   - 确认 **`Release FastGPT`**（`build-fastgpt.yml`，保持固定 `vX.Y.Z` tag）与 **`Release FastGPT-pro`**（`build-admin.yml`，自动附加随机后缀 `vX.Y.Z-<random>`）均已触发运行。若任一工作流未触发或失败，立即排查并向用户报告，**不得继续提交部署模板 PR**。
   - 使用定时唤醒（`schedule`，不用 shell `sleep`）持续监听上述两个工作流，**待两个镜像均构建并推送成功后再进入第 5 节提交文档与部署模板 PR**，防止用户在镜像推完前拉取 `main` 模板遇到 `manifest unknown`。

## 5. 向 `main` 提交发布文档与部署模板 PR

确认第 4 节两个镜像构建工作流均已 `success` 后，从最新 `upstream/main` 创建独立工作分支（如 `docs/release-${tag_name}`，不要在已存在的业务分支或维护分支上叠加提交）：

### 5.1 更新部署模板 YAML 与安装指引（需已获用户确认）

1. 更新对应版本目录的 `deploy/version/<dir>/args.json` 中 `"fastgpt": "${tag_name}"`（若有伴生镜像同步升级，一并更新对应 tag）以及 `deploy/README.md` 版本表。
2. 当 `deploy/version/main/args.json` 切换到新的主稳定次版本（如 `4.17 -> 4.18`）时，同步核查并更新以下版本目录指引，避免安装器文案或文档指向旧版本：
   - `document/public/deploy/install.sh` 中 `get_version_label` 对 `main` 的展示文案（统一保持如 `当前稳定版 (main)`）；
   - `document/public/deploy/SKILL.md` 及中英文故障排查 FAQ（`document/content/self-host/troubleshooting/faq.{mdx,en.mdx}`）中各版本目录的对应说明。
3. 在仓库根目录执行生成脚本：
   ```bash
   node deploy/init.mjs
   ```
4. **强制防退化检查（必做）**：
   - 检查 `git diff deploy/dev/`：当 `main` 处于下一版本开发阶段（例如 `deploy/dev/` 中的沙箱、OpenSandbox 等镜像版本高于 `deploy/version/main/args.json`）时，`node deploy/init.mjs` 可能将 `deploy/dev/docker-compose*.yml` 意外降级回 `args.json` 版本。**如出现非预期降级，必须执行 `git checkout -- deploy/dev/` 还原 `deploy/dev/`！**
   - 检查目标部署目录无残留更新前主版本号（读取更新前 `deploy/version/<dir>/args.json` 的 `tags.fastgpt` 作为 `prev_deploy_tag`），且每个 `document/public/deploy/docker/<dir>/{cn,global}/docker-compose.*.yml` 仅包含预期镜像版本变更，同时运行 `bash -n document/public/deploy/install.sh` 校验安装脚本语法：
     ```bash
     git diff --stat
     git grep -n "${prev_deploy_tag}" -- "deploy/version/${dir}" "document/public/deploy/docker/${dir}" || true
     bash -n document/public/deploy/install.sh
     ```

### 5.2 定稿中英文发布文档

1. 更新 `document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx` 与 `<XYZ>.en.mdx`：
   - Frontmatter 中将 `sidebarTag: 开发中` / `sidebarTag: In dev`（或 `upgradeTags` 中的开发状态项）替换为 `releaseTime: 'YYYY-MM-DD'`，并保留/补齐对应的 `upgradeTags`（如中文 `配置变更`/`升级脚本`，英文 `CONFIG`/`MIGRATION`）；
   - 更新 `description` 以准确概括本版本主要变化，**英文版 `description` 长度须严格控制在 `60–160` 字符之间**（中文 `>= 20` 字符），满足 `document/script/checkNavigation.mjs` 校验规则；
   - 按第 7 节标准格式填写或核对 `### 镜像更新` / `### Image updates`；
   - 确认同目录 `meta.json` / `meta.en.json` 已包含该版本页且中英文一致。
2. 正常执行 `git commit` 触发 `lint-staged`（自动运行 `textlint`、`prettier`、`checkDocRefs`、`initDocTime` 等校验；若无 TTY 导致 GPG 签名失败，允许仅加 `-c commit.gpgsign=false`，仍严禁 `--no-verify`）。
3. 提交后再执行一次 `pnpm -C ./document run initDocTime`；若 `document/data/doc-last-modified.json` 仍有时间戳变化，将其加入并 `git commit --amend --no-edit`，确保文档时间与最终 commit 一致。

### 5.3 推送并创建新版本 PR（目标 `upstream/main`）

1. 核对 `git diff --stat upstream/main..HEAD` 仅包含本次发布相关的部署文件、安装指引、中英文版本文档及文档生成元数据，无无关改动。
2. 推送至 `origin` 并向 `labring/FastGPT` 的 `main` 创建 PR（标题：`docs: publish ${tag_name} release notes and update deployment templates`）。
3. PR 描述必须包含：
   - GitHub Release 链接；
   - 变更摘要（部署模板目录、是否保留 `deploy/dev/`、安装器/FAQ 同步、文档更新项与 `releaseTime`）；
   - **`Release FastGPT` 与 `Release FastGPT-pro` 已构建成功的任务链接**。除非用户明确要求立即合入，否则保持 PR 待审/待合入状态。

## 6. 测试环境全模板部署与实际运行验收

镜像推仓成功并生成新版本部署模板后，联动调用 `$release-deploy-test` 在测试主机（默认 `unbuntu26-dev`）执行发版后部署验收：

1. **执行与推理模型优先策略**：在具备模型选择权的任务/验证链路中，优先选用 **Gemini 4 Hydrogen (High)**（`gemini4h high` 或可用高推理档位模型）进行验收与对话测试。
2. **逐一验证全部部署模板**：覆盖 `document/public/deploy/docker/<dir>/` 下的每一个向量库模板（`pg`、`milvus`、`oceanbase`、`seekdb`、`opengauss`、`zilliz`，同步校验 `cn`/`global` 语法与镜像拉取；其中外部托管型 `zilliz` 无本地容器时，未提供远端凭证须至少完成 Compose 语法与除向量库外服务的校验并如实标注受限项）：
   - 每个可本地拉起的模板均须验证隔离启动、服务健康检查、MongoDB 副本集与对应向量库就绪、核心接口/写入检索与升级任务状态；
   - 串行切换不同模板时：已验证通过的中间模板可在执行多模板批量验收授权下即时清理其隔离容器与卷以释放固定端口和内存；若某一模板验证失败，应保留失败日志或现场定位根因后再清理；最后保留主推模板（默认 `pg`）环境持续运行供用户复核（遵循 `$release-deploy-test` 绝不自动清理最终保留环境的铁律）。
3. **实际运行链路 UI 验收与报告交付**：至少对主推模板（并按需扩展至其他关键模板）通过 `ego-browser` 完成中文全链路实际操作验收（登录激活 → 模型配置与连通性测试 → 知识库上传解析与检索 → 应用创建/调试预览/发布 → 独立对话与免登录分享链接验证），生成带截图的离线 HTML 测试报告交付用户。

## 7. 标准模板（强约束）

### 7.1 镜像更新格式规范

由于国内与海外部署使用的镜像仓库域名不同，**禁止**在镜像更新条目中写死 `ghcr.io/...` 完整地址，统一采用与历史版本一致的 `镜像 tag` 格式；同时**不要在发布文档与 GitHub Release 中列出 `fastgpt-pro`（商业版）镜像**（商业版镜像 tag 会附带随机后缀发布）。

- **中文（GitHub Release 与 `<XYZ>.mdx` 通用）**：

```markdown
### 镜像更新

- 更新 fastgpt-app（FastGPT 主服务）镜像 tag: vX.Y.Z
```

（若同步升级其他伴生镜像，按同格式追加，如 `- 更新 fastgpt-plugin 镜像 tag: vA.B.C`、`- 更新 AI Proxy 镜像 tag: vD.E.F`。）

- **英文（`<XYZ>.en.mdx`）**：

```markdown
### Image updates

- Update the fastgpt-app (FastGPT main service) image tag to vX.Y.Z.
```

### 7.2 GitHub Release 正文模板

前置升级指南保持精简并给出文档链接；功能清单与贡献者清单必须完整（无内容的章节可省略）：

```markdown
## 升级指南

> 完整升级说明与配置细节请见：[V X.Y.Z 更新说明](https://doc.fastgpt.cn/docs/self-host/upgrading/<X-Y>/<XYZ>)

### 镜像更新

- 更新 fastgpt-app（FastGPT 主服务）镜像 tag: vX.Y.Z

### 重要与配置说明

（简明列出关键兼容变更、必填环境变量或停机前提；无变更时写明无需新增环境变量或升级脚本）

### 升级脚本

（简明区分自动执行与手动触发清单；无新增脚本时省略）

## 🚀 新增

（从版本中文文档完整写入，相对链接转为绝对地址）

## ⚙️ 优化

（从版本中文文档完整写入，相对链接转为绝对地址）

## 🐛 修复

（从版本中文文档完整写入，相对链接转为绝对地址）

## What's Changed

（由 GitHub `releases/generate-notes` 自动生成，保留普通 PR 和全部贡献者署名，安全修复仅保留署名）

## New Contributors

（由 GitHub `releases/generate-notes` 自动生成，完整保留所有首次贡献者 `@` 提及）

**Full Changelog**: https://github.com/labring/FastGPT/compare/vPREV...vX.Y.Z
```

## 8. 四语言 SDK 同步发版检查清单（阶段 2 SOP）

当本轮 FastGPT 正式版本（如 `v4.19.0`）包含需要同步发布的官方四语言 SDK（TypeScript / Python / Go / Java）更新时，在发版日按以下清单逐项执行并核验（不得提前用破坏性版本覆盖 `latest`）：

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

## 9. 交付输出要求

完成后简洁汇报以下信息：

1. **发布前核查结论**：Pro 联动 PR 与子模块 SHA、伴生镜像与升级脚本核查结果。
2. **发版产出链接**：版本号 Bump PR、`Release vX.Y.Z` 链接、`Release FastGPT` / `Release FastGPT-pro` 已成功的构建链接。
3. **主干更新 PR**：面向 `main` 的文档与部署模板 PR 链接及改动清单。
4. **测试环境部署验收**：各部署模板验证结果、实际运行 UI 验收 HTML 报告及保留测试环境访问信息。
