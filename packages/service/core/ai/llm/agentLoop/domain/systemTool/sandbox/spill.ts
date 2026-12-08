/**
 * 兼容入口：工具原文快照的会话路径、命名与写入约束已收敛到沙箱文件层。
 *
 * agent-loop 只消费返回的引用；新代码应直接从 `sandbox/application/file` 引入。
 */
export {
  spillToolResponseToSandbox,
  type ToolResponseSpillResult
} from '../../../../../sandbox/application/file';
