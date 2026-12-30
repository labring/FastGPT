---
name: fastgpt-doc-write
description: 新增或修改 document/content/ 下的产品教程、功能说明、配置和部署指南。维护双语 MDX、截图和导航。单独翻译或编写版本说明时使用对应专项。
---

# FastGPT 文档编写规范

编写或更新 `document/content/` 下的 MDX 文档时，先遵守 [document/README.md](../../../../document/README.md) 与术语表 [document/CONTEXT.md](../../../../document/CONTEXT.md)，并执行本规范。

## 1. 提示与高亮块规范

- **提示、版本说明、范围补充等说明性内容，统一使用蓝色高亮块 `<Alert context="info">`**，不要使用普通 Markdown 引用块 `>`。
- 文件顶部导入组件：

```mdx
import { Alert } from '@/components/docs/Alert';

<Alert context="info">

提示内容写在这里，前后保留空行以正确解析 Markdown 语法（加粗、链接、列表等）。

</Alert>
```

- 其他语义按需选用，避免混用：
  - `context="info"`（蓝色，默认）：版本适用范围、前置说明、使用提示、补充说明。
  - `context="warning"`（黄色）：重要注意事项、破坏性操作或兼容性风险提示。
  - `context="error"`（红色）：高危警告、数据丢失或安全风险。
  - `context="success"`（绿色）：推荐实践或完成确认提示。

## 2. 截图与媒体规范

- 按[截图与媒体要求](../../../../document/README.md#screenshots-and-media)在实际环境截图、标注、脱敏和压缩。交付前逐张核对原图、优化图、放大链接和可读性。

- **英文兼容说明**：英文文档共用中文界面截图时，正文中需清晰写出对应英文/界面路径说明，保证英文读者可直接理解。

## 3. 内容结构与导航

- **成对维护**：中文源文 `{name}.mdx` 与英文对应页 `{name}.en.mdx` 成对维护，保持前置条件、步骤、参数、限制与预期结果一致；英文翻译遵循 [fastgpt-doc-translate](../fastgpt-doc-translate/SKILL.md)。
- **导航注册**：新增页面后同步更新同目录 `meta.json` 与 `meta.en.json`，将页面归入唯一的读者入口（使用指南 / 开发者 / 部署与运维）。
- **页面契约**：
  - 任务/配置教程：目标与适用版本 → 效果与生效范围 → 前置条件与操作步骤 → 关键参数/厂商说明 → 验证方式。
  - 参考/规范页：职责 → 请求与响应约定 → 字段表 → 可执行验证示例。
- **Frontmatter 与链接**：必填 `title`、`description`（含冒号时用引号包裹）；站内链接中文使用 `/self-host/...` 等显式路径，英文加 `/en/` 前缀。

## 4. 变更校验

修改完成后，在仓库根目录运行相关文档检查，确保链接、中英文结构与页面渲染无误：

```bash
node document/script/checkDocRefs.js
node document/script/checkEnglishDocs.mjs
```

新增或替换图片时，同时按文档站要求核对文件体积与清晰度（涉及导航、链接或截图引用变更时可补跑 `pnpm --dir document check:docs` 与 `node --test document/script/prepareScreenshots.test.mjs`），并在本地预览（`pnpm --dir document dev`）检查页面排版、蓝色提示块与截图显示效果。
