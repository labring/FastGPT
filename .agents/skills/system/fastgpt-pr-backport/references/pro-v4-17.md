# 对齐 v4.17.x 的 Pro 子模块

- `v4.17.x` 中的 `pro` 必须指向 `labring/fastgpt-pro` 的 `refs/heads/v4.17.x`，不能跟随 main，也不能原样保留源 PR 从 main 带入的 Pro 指针。此规则仅适用于本次约定的 `v4.17.x`；其他目标版本先核实对应的 Pro 分支。
- 核对 `.gitmodules` 中 `pro` 的仓库身份；在目标工作目录中初始化子模块，确认无未提交改动或其他 Git 操作，并选择指向该官方仓库的已验证 remote。取不到维护分支时停止，不回退到 main、不新建 Pro 远端分支。
- 设置 `.gitmodules` 的 `submodule.pro.branch` 为 `v4.17.x`，fetch Pro 的同名分支，并将 `pro` 检出到核实后的远端 tip。需要提交时，将 `.gitmodules` 和 `pro` 的 gitlink 差异作为独立的子模块同步提交，保留 PR 回补提交的来源记录。
- Git 子模块实际记录固定 commit；`branch = v4.17.x` 只指定远端更新时使用的分支，不会自动跟随远端。每次回补与推送前都必须重新核对 Pro 分支 tip，必要时更新指针并重新验证受影响范围；无差异时不创建空提交。
- 若源 PR 依赖维护版 Pro 尚未具备的能力，按逻辑冲突说明缺失依赖并等待答复，不能通过替换指针掩盖不兼容。
