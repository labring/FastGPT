---
name: fastgpt-release-publish
description: 核查指定 FastGPT 版本的发布条件。仅在用户明确要求发布并提供版本时创建 Release。区分候选版、当前稳定版与历史维护版，按目标提交检查镜像标签。只核查、写说明或验收部署时不发布。
---

# FastGPT 版本发布（Release Version）

先确定交付范围和用户指定的完整版本。示例、分支名和上次版本都不能补全缺失参数。

- **仅核查**。完成第 1、2 节后交付阻断项、缺失证据和计划写入的标签。不得修改文件、切换分支、创建或合入 PR、推送标签、触发构建或部署。
- **正式发布**。依次核查、更新版本、创建 Release、确认镜像、更新发布文档与部署模板、验收。按授权执行，已明确委托的步骤无需重复确认。
- **候选版**。保留完整预发布后缀，按[发布标签检查](references/tags.md)执行第 1–4 节。跳过正式版文档定稿、稳定部署模板和 SDK 发布。用户要求预发或验收时使用候选版的实际镜像执行第 6 节。
- 仅编写版本说明或仅验证部署时，按项目指南选择对应入口。

## 1. 解析版本与固定发布上下文

1. **标准化版本号**。以下为正式版格式。候选版必须明确给出完整版本和目标分支，`tag_name` 与 `pkg_version` 保留后缀，查找上一正式版及文档时使用基础版本。正式版支持 `v4.17.6`、`4.17.6` 或 `4176` 输入，统一解析为：
   - 标签名：`tag_name = vX.Y.Z`（例如 `v4.17.6`）
   - 包版本号：`pkg_version = X.Y.Z`（例如 `4.17.6`）
   - 维护分支名：`maint_branch = vX.Y.x`（例如 `v4.17.x`）
   - 文档路径：`document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx` 与 `<XYZ>.en.mdx`（通过已有目录和 frontmatter 交叉确认，不硬拆多位数补丁号）
2. **确认目标仓库与发布分支**：
   - 核实官方上游 `upstream`（`labring/FastGPT`）和目标分支，推送前再核实可写 fork `origin`。只核查时用远端只读查询与已核实的本地快照。缺少提交或标签时在独立临时克隆中获取，不更新原工作树的引用、索引或文件。
   - 用 `git ls-remote --heads upstream "refs/heads/${target_branch}"` 核实完整的 `release_sha`，确认本地具备该提交、完整可达历史及上游标签。文档另记 `upstream/main` 快照。下列分支推断只适用于正式发布，核查阶段不创建分支。
   - **维护补丁版**（如 `v4.17.6`）：若远端已存在 `upstream/vX.Y.x`，目标发布分支为 `vX.Y.x`。
   - **新次版本**（如 `v4.18.0`）：若尚无 `upstream/vX.Y.x`，需先向用户确认是从 `upstream/main` 切出新维护分支 `vX.Y.x` 还是直接以 `main` 发布。
3. **定位上一正式版本**：在目标发布提交 `${release_sha}` 的可达历史中，按语义版本筛选严格低于 `vX.Y.Z` 且满足正式版格式（`^v[0-9]+\.[0-9]+\.[0-9]+$`，排除 `alpha` / `beta` / `rc` 等预发布 tag）的最近正式发布 tag 作为唯一基线 `prev_tag`，供第 2 节提交审计、Pro 子模块比对与第 4 节 `releases/generate-notes` 统一复用：
   ```bash
   prev_tag=$(
     git tag --merged "${release_sha}" --sort=-v:refname \
       | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
       | awk -v cur="${tag_name%%-*}" '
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
   未找到基线时报告缺失，不用空值继续做差异核查。核实基线标签与上游指向一致。

   （若目标发布分支已包含更高版本或需与 `deploy/version/<dir>/args.json` 当前线上镜像对比残留旧版本，部署目录残留检索以更新前 `args.json` 的 `tags.fastgpt` 为准；若远端已存在 `refs/tags/${tag_name}`，立即停止并报告，不得覆盖历史 tag。）
4. **确认部署 YAML 修改授权**：修改任何部署相关 `.yml` / `.yaml` 文件前必须获得用户明确确认。若用户发起本次发布时尚未授权修改部署 YAML，在第 5 节编辑 `deploy/` 前先向用户确认。

## 2. 发布前全项核查（Pre-flight Audit）

对固定的目标提交执行以下 7 项只读核查。依赖工作区内容的命令在该提交的隔离副本中执行，完整汇总后再决定下一步。缺少权限或证据时报告未验证范围，不把缺失证据当作通过。阻断项解决后重新核对受影响的检查。

### 检查 1：Pro 联动 PR 与子模块对齐（阻断）

1. 列出主仓本次发布范围内的全部已合入提交与关联 PR：
   ```bash
   git log --oneline "${prev_tag}..${release_sha}"
   ```
2. 核对 `pro` 子模块基线与目标指针：
   ```bash
   pro_old=$(git ls-tree "${prev_tag}" pro | awk '{print $3}')
   pro_new=$(git ls-tree "${release_sha}" pro | awk '{print $3}')
   ```
3. 检查 `labring/fastgpt-pro` 的未合入 PR 与目标 Pro 分支 tip（维护线对应 `vX.Y.x`，主线对应 `main`）：
   ```bash
   gh pr list --repo labring/fastgpt-pro --state open --limit 50 \
     --json number,title,baseRefName,headRefName,body,url
   gh api "repos/labring/fastgpt-pro/git/ref/heads/${pro_target_branch}" --jq '.object.sha'
   ```
4. **必须核查两类问题**：
   - **主仓已合入但 Pro 未合入**：排查主仓本批 PR（尤其是改动 `packages/global`、`packages/service`、`/proApi/*`、共享契约、权限/计费/SSO/同步等模块，或在 PR 描述/评论中引用 `fastgpt-pro` 的 PR），确认是否存在对应 Pro PR 仍为 `OPEN`、或已合入 `pro/main` 但未回补到 `pro/${pro_target_branch}` 的情况。发现即阻断。
   - **Pro 子模块指针未同步**：若 `pro_new` 落后于 `fastgpt-pro/${pro_target_branch}` 的远端 tip，或维护分支 `.gitmodules` 中 `submodule.pro.branch` 未指向对应维护分支，列为阻断项。核查阶段不改指针、不启动回补。
5. 读取 `pro` 在 `${pro_old}..${pro_new}` 间的实际提交记录（`git -C pro log --oneline ${pro_old}..${pro_new}`），用于后续文档完整性核查。

### 检查 2：`package.json` 版本号检查

- 检查目标发布分支上的 `projects/app/package.json` 中 `"version"` 字段：
  ```bash
  git show "${release_sha}:projects/app/package.json" | head -n 10
  ```
- 若尚未更新为 `${pkg_version}`，标记在阶段 3 中通过独立版本 bump PR 完成更新；禁止在 `"version"` 仍为旧版本号时创建 Release tag。
- 若本轮同步发布了同仓库其他独立包或服务，一并核对对应 `package.json` 版本号。

### 检查 3：伴生镜像与跨服务运行态兼容性（阻断）

- 审查 `${prev_tag}..${release_sha}` 与 `${pro_old}..${pro_new}` 中涉及外部/伴生服务的接口调用、配置项或协议变更（例如 `fastgpt-sso-service`、`fastgpt-plugin`、`fastgpt-code-sandbox`、`fastgpt-agent-sandbox*`、`aiproxy`、`opensandbox`）。
- 若代码新增了对伴生服务新接口或新版本镜像的硬依赖，核查对应镜像（如 GHCR 最新发布时间与 tag）是否已构建发布且包含该能力：
  - 若伴生镜像尚未发布且缺乏降级兼容，**立即阻断发布**并向用户说明缺失项与兼容风险；
  - 若需要用户同步升级某伴生镜像，记录准确的新 tag，供文档「镜像更新」与 `deploy/version/<dir>/args.json` 同步更新。

### 检查 4：系统升级脚本、数据库与配置变更核查

- 检查 `projects/app/src/migration/tasks/` 在本发布范围内是否有新增或修改的迁移脚本，核对自动执行与手动触发（`manual: true`）属性、前置依赖及失败重试边界。
- 检查是否涉及新增/废弃环境变量、默认值变化、数据库索引变更或破坏性 API/行为兼容影响，确保与发布文档「重要说明」「升级指南」一致。
- 运行 `pnpm --silent db:ob:inspect -- --gaps` 按 [扫描结果与销项协议](../fastgpt-oceanbase-adapt/SKILL.md#扫描结果与销项协议) 核查完整性及适配缺口。OB GA 前仅盘点汇总不阻断；首个 OB GA 核对是否已将发布迁移 SHA-256 冻结至 `FROZEN_PUBLISHED_OCEANBASE_MIGRATION_CHECKSUMS`；OB GA 后涉及核心链路、权限或计费的未适配缺口默认阻断发版（除非发布文档明确声明暂不支持且入口已 fail-closed）。

### 检查 5：中英文发布文档完整性核查

- 在 `upstream/main` 上读取目标版本的中文与英文文档（`document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx`、`<XYZ>.en.mdx`）及同目录 `meta.json` / `meta.en.json`。
- 逐条对照主仓 `${prev_tag}..${release_sha}` 与 `pro` `${pro_old}..${pro_new}` 的全部真实代码变更，核验：
  1. 所有用户可感知的新增、优化、修复及升级动作是否已完整记录且无虚构。安全修复按[版本文档的统一表述](../../doc/fastgpt-release-docs/references/writing.md#安全修复统一表述)核对，合并为一条即视为完整；
  2. 无用户感知的内部杂项（测试、`.agents/skills/`、内部脚本等）未混入；
  3. 中英文内容、条目数量与顺序一致，且保留人工编辑决策；
  4. `meta.json` / `meta.en.json` 已包含该版本页面。
- 文档缺失或遗漏重要变化时，列明缺口、依据和影响。只读核查不补写，也不调用版本说明或翻译 Skill。正式版关键升级说明缺失时阻断发布。

### 检查 6：目标分支 CI 与待合入阻塞 PR 核查（阻断）

- 检查 `labring/FastGPT` 指向 `${target_branch}` 的 `OPEN` PR，确认无遗漏待合入的本版本 PR。应合未合的 PR 列为阻断项，核查时不合入。
- 检查 `${release_sha}` 与最近合入 PR 的 CI 状态，分支推进后重新核实发布范围：
  - 维护分支使用其他版本的工作流时核对实际运行版本。怀疑误报时先列为待验证，仅在允许验证时用目标提交和锁定的 Pro 复测受影响单测及类型检查，不能据猜测放行。

### 检查 7：发布时间与发布标签（阻断）

确认发布日期（默认本地日期）和当前稳定版本。按[发布标签检查](references/tags.md)逐个核对 GitHub Release、主仓和 Pro 镜像及实际参与的镜像仓库。需要保留 `latest` 时，若任一发布路径会覆盖它或无法核实，停止在所有发布写入之前。

## 3. 处理缺口与更新版本

只核查时在此之前停止。实际发布时，仅在授权范围内处理缺口。若已要求补写文档，按[写作规则](../../doc/fastgpt-release-docs/references/writing.md)更新中英文内容并验证。仅在显式调用时启动完整版本说明流程。重新核查最新目标，阻断未解除不得继续。

当检查 2 确认 `projects/app/package.json` 的 `"version"` 尚未等于 `${pkg_version}` 时执行（已等于则跳过）：

1. 在独立临时 worktree 中基于已核实的 `${release_sha}` 创建分支 `chore/bump-app-version-${tag_name}`，避免污染当前工作区。
2. 仅将 `projects/app/package.json` 的 `"version"` 更新为 `"${pkg_version}"`，核对 `git diff` 仅此 1 行改动。
3. 正常通过仓库 `.husky/pre-commit` 提交（严禁 `--no-verify`），推送到 `origin`：
   ```bash
   git commit -m "chore: bump app version to ${pkg_version}"
   git push -u origin "chore/bump-app-version-${tag_name}" --force-with-lease
   ```
4. 向 `labring/FastGPT` 创建 base 为 `${target_branch}` 的 PR（标题 `chore: bump app version to ${pkg_version}`）并 squash 合入，随后清理临时 worktree 与临时分支。
5. 重新 `git fetch upstream "${target_branch}"`，确认 `upstream/${target_branch}` HEAD 已是该版本号提交。

## 4. 创建 GitHub Release 并监听镜像构建成功

刷新目标分支并**重新固定最终 `release_sha`**。核对提交差异、版本号、Pro、CI、远端同名标签和[各渠道标签](references/tags.md)。有新提交时重新审查差异并复跑受影响检查。发布配置、预期标签或目标 SHA 仍有疑问时停止，禁止用临时标签试推。

1. 按[GitHub Release 模板](references/templates.md)生成发布说明。候选版明确标注预发布，不填写正式发布日期。
   - 前置「升级指南」（含 `### 镜像更新`、`### 重要与配置说明`、`### 升级脚本`）保持精简并链接至完整产品文档；严禁在「镜像更新」中写成带固定仓库域名的格式，也不列出带随机后缀的 `fastgpt-pro`。
   - **完整写入功能清单**：从版本中文文档完整纳入 `## 🚀 新增`、`## ⚙️ 优化` 与 `## 🐛 修复`（将文档站相对链接转为 `https://doc.fastgpt.cn/docs/...` 绝对地址）。
   - **必须附带完整贡献者清单**：直接复用第 1 节确定的可达正式版基线 `prev_tag`，通过 GitHub `releases/generate-notes` 接口生成 `## What's Changed`（含 PR 作者 `@` 提及）、`## New Contributors`（首次贡献者 `@` 提及）与 `Full Changelog`：
     ```bash
     gh api repos/labring/FastGPT/releases/generate-notes \
       -f tag_name="${tag_name}" \
       -f target_commitish="${release_sha}" \
       -f previous_tag_name="${prev_tag}" \
       --jq '.body'
     ```
     发布前检查生成内容。所有安全修复合并为「🐛 修复」下的一条「修复安全问题。」，不在其他章节重复。从自动生成的清单中移除相关 PR 标题、编号和链接，保留作者署名并去重。无安全修复时不添加该条目。

     （若正文与贡献者清单合并后超过 GitHub 125,000 字符上限，可省略末段「🛠️ 代码优化」以保全完整功能清单与贡献者清单。）
2. 仅在最终核对通过且目标标签尚不存在时，按[发布标签检查](references/tags.md)选择 `release_kind`。使用 Bash，固定完整提交 SHA。版本号、标题和说明均使用本次经核实的值。

   ```bash
   (
     set -eu
     [[ ${release_sha:?} =~ ^[0-9a-f]{40}$ ]] || exit 1
     [[ ${tag_name:?} =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || exit 1
     if [[ $tag_name == *-* ]]; then
       [[ ${release_kind:?} == candidate ]] || exit 1
     else
       [[ ${release_kind:?} != candidate ]] || exit 1
     fi
     case "$release_kind" in
       candidate) flags=(--prerelease --latest=false) ;;
       historical|stable-no-latest) flags=(--latest=false) ;;
       stable) flags=(--latest) ;;
       *) exit 1 ;;
     esac
     gh release create "${tag_name:?}" --repo labring/FastGPT \
       --target "${release_sha:?}" --title "$tag_name" \
       --notes-file "${notes_file:?}" "${flags[@]}"
   )
   ```

   回读 tag 指向、预发布状态和 GitHub 最新版本。请求超时先核实远端，禁止盲目重建或移动已存在的标签。

3. 核查 GitHub Actions 触发情况并**持续监听直至两个镜像构建全部成功**：
   ```bash
   gh run list --repo labring/FastGPT --branch "${tag_name}" --limit 5 \
     --json workflowName,headSha,status,conclusion,url
   ```
   - 确认 **`Release FastGPT`**（`build-fastgpt.yml`，保持完整 `${tag_name}`）与 **`Release FastGPT-pro`**（`build-admin.yml`，保留预发布后缀并按目标工作流追加随机后缀）均已触发运行。若任一工作流未触发或失败，立即排查并向用户报告，**不得继续提交部署模板 PR**。
   - 按 tag 和 `release_sha` 核对实际构建与各渠道镜像摘要，确认 `latest` 符合预期。两端推送完成后，正式版进入第 5 节。候选版按本次授权验收后交付，不进入第 5 节。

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
   - 检查 `git diff deploy/dev/`：当 `main` 处于下一版本开发阶段（例如 `deploy/dev/` 中的沙箱、OpenSandbox 等镜像版本高于 `deploy/version/main/args.json`）时，`node deploy/init.mjs` 可能将 `deploy/dev/docker-compose*.yml` 意外降级回 `args.json` 版本。运行前记录已有改动，出现非预期降级时只撤回本次生成的差异，不覆盖已有改动。
   - 检查目标部署目录无残留更新前主版本号（读取更新前 `deploy/version/<dir>/args.json` 的 `tags.fastgpt` 作为 `prev_deploy_tag`），且每个 `document/public/deploy/docker/<dir>/{cn,global}/docker-compose.*.yml` 仅包含预期镜像版本变更，同时运行 `bash -n document/public/deploy/install.sh` 校验安装脚本语法：
     ```bash
     git diff --stat
     git grep -n "${prev_deploy_tag}" -- "deploy/version/${dir}" "document/public/deploy/docker/${dir}" || true
     bash -n document/public/deploy/install.sh
     ```

### 5.2 定稿中英文发布文档

1. 更新 `document/content/self-host/upgrading/<X-Y>/<XYZ>.mdx` 与 `<XYZ>.en.mdx`：
   - 按[版本页面状态](../../doc/fastgpt-release-docs/references/writing.md#版本页面状态)移除开发标记并填写实际发布日期，保留并补齐对应标签（如中文 `配置变更`、`升级脚本`，英文 `CONFIG`、`MIGRATION`）。
   - 更新 `description` 以准确概括本版本主要变化，**英文版 `description` 长度须严格控制在 `60–160` 字符之间**（中文 `>= 20` 字符），满足 `document/script/checkNavigation.mjs` 校验规则；
   - 按[镜像更新格式](references/templates.md)填写或核对 `### 镜像更新` / `### Image updates`；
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

镜像推仓成功后，正式版使用新生成的部署模板。候选版仅在已授权验收时使用隔离模板副本和本次镜像，不改仓库正式模板。调用[部署验收](../fastgpt-release-verify/SKILL.md)（`$fastgpt-release-verify`）执行以下步骤。

1. **确认验收条件**。按部署验收流程核对隔离主机、模型渠道和浏览器。缺少条件时记录受影响的模板和未验证项。
2. **逐一验证全部部署模板**：覆盖 `document/public/deploy/docker/<dir>/` 下的每一个向量库模板（`pg`、`milvus`、`oceanbase`、`seekdb`、`opengauss`、`zilliz`，同步校验 `cn`/`global` 语法与镜像拉取；其中外部托管型 `zilliz` 无本地容器时，未提供远端凭证须至少完成 Compose 语法与除向量库外服务的校验并如实标注受限项）：
   - 每个可本地拉起的模板均须验证隔离启动、服务健康检查、MongoDB 副本集与对应向量库就绪、核心接口/写入检索与升级任务状态；
   - 串行切换不同模板时：已验证通过的中间模板可在执行多模板批量验收授权下即时清理其隔离容器与卷以释放固定端口和内存；若某一模板验证失败，应保留失败日志或现场定位根因后再清理；主推模板（默认 `pg`）按部署验收时确定的保留或清理约定处理，并在报告中注明最终状态。
3. **实际运行链路 UI 验收与报告交付**：至少对主推模板（并按需扩展至其他关键模板）通过浏览器完成中文全链路实际操作验收（登录激活 → 模型配置与连通性测试 → 知识库上传解析与检索 → 应用创建/调试预览/发布 → 独立对话与免登录分享链接验证），生成带截图的离线 HTML 测试报告交付用户。

## 7. SDK 同步发布

仅在正式版包含 SDK 变更且已授权同步发布时，读取[四语言 SDK 清单](references/sdk.md)。普通应用发版不自动推送 SDK 标签。

## 8. 交付

按实际执行范围交付，未执行的步骤说明原因。

1. **发布前核查结论**：目标提交、Pro 指针、伴生镜像、升级脚本和各渠道标签的预期与实测结果。
2. **发版产出链接**：版本号 Bump PR、`Release vX.Y.Z` 链接、`Release FastGPT` / `Release FastGPT-pro` 已成功的构建链接。
3. **主干更新 PR**：面向 `main` 的文档与部署模板 PR 链接及改动清单。
4. **测试环境部署验收**：交付各模板的验证结果、UI 验收 HTML 报告及环境最终状态。仅对仍保留的实例提供访问信息。
