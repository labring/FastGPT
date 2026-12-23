# 资源权限设计规范

先明确谁能对哪个资源执行什么操作。**能沿用所属资源权限时，直接复用其鉴权。** 需要单独授权时，在共用的 [`resource_permissions`](../../packages/dal/db/repos/resourcePermission/repo.type.ts) 中维护该资源的访问控制列表（ACL）。是否继承取决于父级授权变化是否应影响子级。

## 选择授权方式

| 业务需求 | 首选方案 | 现有示例 |
| --- | --- | --- |
| 访问范围始终跟随所属资源 | 从服务端记录确认归属，复用所属资源的鉴权，不重复存权限 | [数据块沿用所属文档权限](../../packages/service/support/permission/dataset/auth.ts) |
| 可以单独分享，授权不随目录变化 | 按资源记录协作者，只开放业务需要的角色 | [工具密钥](../../packages/service/support/permission/toolSecret/auth.ts)可分享使用权，只有创建者能修改分享范围 |
| 可以单独授权，还要跟随父级授权变化 | 复用资源树权限服务，写入时保存包含继承结果的完整 ACL | [启用文档权限后的知识库文件和目录](../../packages/service/support/permission/collection/controller.ts) |

区分团队所有者、资源所有者（Owner）和管理者（Manage）。明确谁能在根目录或子目录创建资源、管理协作者、删除资源或转移所有权。例如，删除应用、知识库、技能或转移其所有权都要求 Owner，仅有 Manage 不够。

## 同一操作共用鉴权规则

- **角色与操作**　独立授权的资源在 [`PerResourceTypeEnum`](../../packages/global/support/permission/constant.ts) 登记。复用 [`Permission`](../../packages/global/support/permission/controller.ts) 和角色到操作权限的映射，按操作检查权限，前端只据此展示可用操作。
- **成员与团队**　在 [API 或编排入口](./syntax.md#分层架构)确认身份、团队和目标资源的归属。按[通用成员权限规则](../../packages/service/support/permission/controller.ts)，个人记录优先，显式 `0` 也生效。仅在没有个人记录时合并成员组和组织权限。
- **列表与批量操作**　同一身份、同一操作的列表和详情共用角色映射和个人权限优先级。分页和总数都按可见范围计算。批量查询候选 ID 的权限，逐项判定。
- **应用运行**　区分运行人个人授权和[应用版本的资源授权](../design/core/app/app-resource-permission.md#5-运行时授权)。命中版本授权时仍须检查资源是否存在、可用。

## 权限变更与继承

复用 [`ResourcePermissionService`](../../packages/service/support/permission/resourcePermissionService.ts) 和[继承策略](../../packages/service/support/permission/resourcePermissionPolicy.ts)。资源树通过[领域适配器](../../packages/service/core/ai/skill/manage/permissionAdapter.ts)接入。新接入的继承型资源读取自身的完整 ACL。

历史记录缺少 `inheritPermission` 时按继承处理，只有显式 `false` 才表示独立授权。[技能鉴权中的父级补查](../../packages/service/support/permission/skill/auth.ts)用于兼容历史数据，新增资源无需照搬。

| 操作 | 必须保持的结果 |
| --- | --- |
| [创建](../../projects/app/src/pages/api/core/ai/skill/create.ts) | 记录资源自身的 Owner。开启继承时合并父级授权，父级 Owner 仅传递 Manage |
| 修改协作者 | 根据变更前后的差异，校验操作者能否修改本人或管理者的权限。用新旧 ACL 同步继承中的后代，遇到独立分支停止。涉及 Pro 时核对协作者管理入口 |
| 断开与恢复继承 | 子级授权与继承要求冲突时断开继承，保存本次确认的完整授权。恢复时合并当前父级授权，保留子级独有权限并同步继承子树 |
| [移动](../../projects/app/src/service/core/ai/skill/move.ts) | 从服务端记录确定原位置，校验移出和移入权限。移除仅从旧父级继承的权限，保留自身独有权限，合并新父级授权并同步继承子树。独立节点保持独立 |
| 转移所有权 | 在 Pro 转移入口核对接收成员的团队归属和转移范围，同步资源归属及新旧 Owner 的授权记录 |
| 删除 | 资源删除生效后不可再访问，按资源范围清理对应的授权记录 |

需要同时生效的资源和权限写入共用[同一事务](./syntax.md#数据库与持久化访问)。大规模传播或回填按[批量读写与事务边界](./syntax.md#批量读写与事务边界)确定生效时机。提交后再清除相关缓存，按[审计规范](./syntax.md#权限凭据与输入安全)记录实际变更。

## 验证

按改动选择相关场景，从实际入口验证操作结果和变更后的权限。

- [ ] [成员权限](../../packages/service/test/support/permission/controller.test.ts)　组内可读、个人权限为 `0` 的成员不能靠组权限重新获得访问权。核对列表和详情结果。
- [ ] [继承与移动](../../packages/service/test/support/permission/inheritPermission.test.ts)　父级撤权或移出目录后，仅从旧父级获得的权限消失，子级独有权限和独立分支不变。
- [ ] [所有权](../../packages/service/test/support/permission/resourcePermissionPolicy.test.ts)　父目录和子资源分属两人时，父目录 Owner 仅凭继承不能执行子资源的 Owner 专属操作。
