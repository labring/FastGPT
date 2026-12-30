# 发布标签检查

在准备发布和创建标签前分别核对。只读核查也执行第一轮。所有检查均针对实际目标 ref，不能套用其他分支的行为。

## 确定发布类型

| 类型 | release_kind | GitHub Release | 镜像 latest | 部署模板 |
| --- | --- | --- | --- | --- |
| 候选版或其他预发布版本 | `candidate` | 预发布，不设最新 | 保留 | 不改正式模板 |
| 历史维护线或旧补丁 | `historical` | 不设最新 | 保留 | 对应的 `deploy/version/vX.Y/args.json` |
| 当前稳定版且明确不更新 latest | `stable-no-latest` | 不设最新 | 保留 | 仅按明确指定的范围更新 |
| 新的当前稳定版 | `stable` | 设为最新 | 按发布计划更新 | `deploy/version/main/args.json` |

先看版本的预发布后缀，再比对已发布的稳定版本和维护线。用户要求保留 latest 时不得改用会覆盖它的分支。若各渠道要求不同，分开记录并逐项核实，不能仅按主次版本号判断。版本、分支或渠道归属无法确定时先澄清。

## 核对目标提交

1. 固定完整提交 SHA 和拟发布的完整 tag。检查同名远端 tag 和 Release。已存在时不得覆盖。只核查已发布版本时列出现状。
2. 从目标提交枚举可能匹配该 tag 的 GitHub Actions 与实际启用的镜像同步流水线。检查 `.github/workflows/build-fastgpt.yml`、`build-admin.yml` 和适用的 Forgejo 工作流，追到复用任务及实际推送清单。检查触发条件、版本校验、后缀处理、矩阵、别名与额外镜像仓库。用加随机后缀前的版本判断 Pro 是否属于候选版。示例只读取对象，不执行工作流。

   ```bash
   git ls-tree -r --name-only "$release_sha" -- .github/workflows .forgejo/workflows
   git show "$release_sha:.github/workflows/build-fastgpt.yml"
   git show "$release_sha:.github/workflows/build-admin.yml"
   ```

3. 分渠道记录仓库、当前 latest 指向、拟写标签、依据及是否符合目标。`gh release create --latest=false` 只控制 GitHub Release。若镜像步骤始终同时写版本标签和 latest，候选版及不允许移动 latest 的维护版必须阻断。仅排除带后缀的版本也不能保护历史正式版。无法证明会保留时同样阻断，不能试推后回滚。
4. 实际发布前再次核对目标 SHA、远端标签及以上结论。发布后对照实际构建关联的提交和各渠道镜像摘要，分别报告已核实与未核实项。出现意外变化时停止后续推广，先排除并发发布，未经授权不改回标签。
