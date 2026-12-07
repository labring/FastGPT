import z from 'zod';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';

/* ============================================================================
 * API: 端到端测试 Kubernetes 动态 PVC 在线扩容能力
 * Route: POST /api/admin/system/config/testSandboxPvcResize
 * Method: POST
 * Description: 使用已保存的 Kubernetes 沙盒配置，创建临时 1Gi PVC 与临时沙盒 Pod，实测 1Gi -> 2Gi 在线扩容并自动清理
 * Tags: ['Admin', 'InstanceConfig', 'AgentSandbox']
 * ============================================================================ */

export const TestSandboxPvcResizeResponseSchema = z.object({
  supported: z.boolean().meta({
    description: '当前集群是否通过 1Gi 初始卷与 +1Gi 在线扩容验证',
    example: true
  }),
  responseTimeMs: z.number().nonnegative().meta({
    description: '端到端实测总耗时（毫秒）',
    example: 8420
  }),
  initialBytes: z.number().nonnegative().optional().meta({
    description: '初始 1Gi PVC 挂载后容器内文件系统总容量（字节）',
    example: 1038090240
  }),
  resizedBytes: z.number().nonnegative().optional().meta({
    description: '在线扩容至 2Gi 后容器内文件系统总容量（字节）',
    example: 2095054848
  }),
  error: z.string().optional().meta({
    description: '测试失败时的脱敏诊断信息',
    example: 'StorageClass does not allow volume expansion'
  })
});
export type TestSandboxPvcResizeResponse = z.infer<typeof TestSandboxPvcResizeResponseSchema>;

export const AdminInstanceConfigTestSandboxPvcResizePath: OpenAPIPath = {
  '/api/admin/system/config/testSandboxPvcResize': {
    post: {
      summary: '测试 Kubernetes 沙盒动态 PVC 在线扩容能力',
      description:
        '仅超级管理员 root 可调用。使用已保存的 Kubernetes 沙盒配置创建临时 1Gi PVC 与临时沙盒 Pod，实测 1Gi -> 2Gi 在线扩容能力并在结束后强制清理临时资源，不写入沙盒实例库',
      tags: [DevApiTagsMap.adminSettings],
      responses: {
        200: {
          description: '实测完成',
          content: {
            'application/json': {
              schema: TestSandboxPvcResizeResponseSchema
            }
          }
        }
      }
    }
  }
};
