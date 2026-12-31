# GitHub Actions 与 Forgejo 同步规范

[GitHub 工作流](../../.github/workflows/)服务开源仓库，[Forgejo 工作流](../../.forgejo/workflows/)服务内网构建与测试。两端执行环境不同，配对任务须交付一致的业务结果。

## 配对范围

- 以目标分支的实际文件及调用关系为准。已有同名配对时，任一侧发生业务变更都要核对另一侧。改名和删除时检查触发器、依赖任务与产物引用。
- 新增 OCI 镜像构建、单测、集成测试或内网需要复用的任务且没有配对时，先确认是否建立 Forgejo 版本。用途不明确时先确认。
- PR 预览、文档站、Helm 发布和 GitHub Issue 管理等平台专属任务通常无需配对。说明依据，不按文件名前缀直接决定。

## 平台差异

| 范围 | Forgejo 要求 |
| --- | --- |
| 镜像与登录 | 从 `github.server_url` 推导 `REGISTRY`。使用内网凭据，去掉外部 registry 登录、对应标签与硬编码的 `ghcr.io`。 |
| Action 与权限 | 使用对应的 `forgejo/*`。移除或改写 `actions/github-script`、PR 评论与证明生成步骤，移除不适用的 `attestations`、`id-token`、`issues` 和 `pull-requests` 写权限。保留相应的测试与结果摘要。下载外部二进制时按需配置代理和预下载。 |
| 代理与构建 | 构建任务先读取 `vars.AB_*` 代理变量并写入 BuildKit 配置。buildx 使用多行 `driver-opts` 和 `config: /tmp/buildkit/buildkitd.toml`。不写死代理地址。 |
| 产物与运行器 | 用 `forgejo/download-artifact` 按名称下载，避免 `pattern` 和 `merge-multiple`。矩阵内显式指定每个 runner，任务使用 `matrix.runs-on`。 |
| 版本与触发 | 构建任务提供 `workflow_dispatch.inputs.version`，版本解析覆盖手动触发。核对自动触发条件、版本计算和实际产物。 |

## 验收清单

- [ ] 两端的构建步骤、测试命令、矩阵维度、版本和产物语义一致。记录必要的平台差异。
- [ ] 逐项核对适用的平台约束。删除平台专属步骤后，无悬空的 `needs`、输出或产物引用。
- [ ] 修改过的 YAML 语法有效。实际运行证据注明平台、提交和任务；未运行的平台单列。
