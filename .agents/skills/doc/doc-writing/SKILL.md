---
name: doc-writing
description: 编写或修改 FastGPT 官方产品文档与部署运维文档（document/content/ 下的 MDX 页面）。涵盖提示高亮块（蓝色 Alert）、整屏标红截图、中英文双语成对维护、导航注册与校验流程。在新增教程、配置指南、功能说明或更新现有文档页面时使用；仅做翻译时使用 doc-i18n，仅做版本更新说明时使用 fastgpt-release-docs。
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

- **整屏截取**：界面配置与使用步骤截图需在真实运行环境中截取**完整整屏**（保留左侧导航或页面上下文），不要裁成缺乏定位上下文的局部碎片。
- **红框标注**：在截图中用清晰的**红色边框**圈出本次操作对应的导航入口、配置区块或关键开关，确保四条边框完整可见、不被视口边缘裁切。
- **脱敏与清理**：截图前隐藏开发模式浮层（如 `nextjs-portal`）、浏览器插件浮窗，替换或遮挡内网 IP、真实密钥、账号敏感信息。
- **资源存放与体积控制（≤ 200 KB）**：
  - 原图存放于 `document/public/imgs/<topic>/`，可通过 `node document/script/prepareScreenshots.mjs` 生成优化图 `document/public/imgs/optimized/<topic>/<name>.png.webp`；正文优先引用优化路径（并保留对应的 `/imgs/<topic>/` 放大原图），填写有语义的 `alt` 文本。
  - **单张图片（含入库原图及优化产物）须控制在 200 KB（200,000 字节）以内**：允许通过**调整尺寸**（如将高分屏 2x/3x 截图等比缩放至约 1200–1500px 宽）、**压缩优化**（无损压缩、调色板量化或调节质量参数）及**格式转换**（如 PNG 转 WebP 等）来达标。
  - **清晰度底线**：不得为满足体积上限而过度降低分辨率或画质，确保界面文字、数值与红框边缘清晰可辨；压缩后须实际打开图片复核视觉清晰度。
  - **无法压入 200 KB 时提示用户**：若尝试尺寸缩放、压缩调参与格式转换后，仍无法在**保持清晰可读**的前提下将体积压至 200 KB 以内，**停止继续压缩劣化并明确向用户提示**（说明当前最小可读体积与卡点，并给出拆分为聚焦步骤图或由用户确认放宽/改用外链等建议）。
- **英文兼容说明**：英文文档共用中文界面截图时，正文中需清晰写出对应英文/界面路径说明，保证英文读者可直接理解。

## 3. 内容结构与导航

- **成对维护**：中文源文 `{name}.mdx` 与英文对应页 `{name}.en.mdx` 成对维护，保持前置条件、步骤、参数、限制与预期结果一致；英文翻译遵循 [doc-i18n](../i18n/SKILL.md)。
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

新增或替换图片时，同时核对单张文件体积 `<= 200 KB` 与肉眼清晰度（涉及导航、链接或截图引用变更时可补跑 `pnpm --dir document check:docs` 与 `node --test document/script/prepareScreenshots.test.mjs`），并在本地预览（`pnpm --dir document dev`）检查页面排版、蓝色提示块与截图显示效果。
