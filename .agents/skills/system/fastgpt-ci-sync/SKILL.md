---
name: fastgpt-ci-sync
description: 新增、修改或审查 FastGPT 的 GitHub Actions 或 Forgejo 工作流时，核对配对关系并同步适用改动。仅查询 CI 状态、日志或失败原因时不使用。
---

# FastGPT CI 工作流同步

1. **确定范围。** 从本次 diff 找出新增、修改、删除或改名的工作流。比较 [.github/workflows/](../../../../.github/workflows/) 与 [.forgejo/workflows/](../../../../.forgejo/workflows/) 的实际文件，按[配对规则](../../../code/ci.md#配对范围)判断是否需要同步。
2. **核对差异。** 先比较改动前的两份文件，区分已有的平台差异和本次变更。仅审查时指出缺失的同步项和影响，不修改工作流。
3. **同步改动。** 保留业务步骤，按[平台差异](../../../code/ci.md#平台差异)调整执行环境。需要具体写法时查[转换示例](references/conversion.md)。新建配对或修改部署 YAML 前落实相应确认要求。
4. **验证结果。** 按[验收清单](../../../code/ci.md#验收清单)检查两端行为。用 `actionlint` 或 YAML 解析器检查修改过的文件，区分语法检查与实际 CI 运行结果。

交付时列出已同步的文件、保留的平台差异和未同步的原因。移除平台专属能力时说明内网影响并确认取舍。
