# 发布模板

## 镜像更新格式规范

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

## GitHub Release 正文模板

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
