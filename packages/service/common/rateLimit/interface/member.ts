import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { defineRateLimitInterface } from '../core';
import { RateLimitSceneEnum } from '../type';

export const MemberRateLimitPolicy = {
  GetLlmRequestRecord: 'get-llm-request-record',
  ChatAgentHelperCompletions: 'chat-agent-helper-completions',
  Transcriptions: 'transcriptions',
  RedeemCoupon: 'redeem-coupon',
  RefundBill: 'refund-bill',
  CreateBill: 'create-bill',
  ExportMembers: 'export-members',
  CheckPayResult: 'check-pay-result',
  ExportUsage: 'export-usage',
  ExportDataset: 'export-dataset',
  DownloadDatasetArchive: 'download-dataset-archive',
  ExportChatLogs: 'export-chat-logs',
  ModelManageMutate: 'model-manage-mutate',
  ModelManageQuery: 'model-manage-query',
  ModelTest: 'model-test'
} as const;

export type MemberRateLimitPolicy =
  (typeof MemberRateLimitPolicy)[keyof typeof MemberRateLimitPolicy];

type MemberRateLimitParams = {
  policy: MemberRateLimitPolicy;
  memberId: string;
};

/** 成员场景的额度统一在接口层维护，避免业务路由自行声明窗口或额度。 */
const memberRateLimitConfig = {
  // 查看单条 LLM 请求记录，避免高频查询明细。
  [MemberRateLimitPolicy.GetLlmRequestRecord]: { limit: 5, seconds: 1 },
  // Chat Agent 辅助生成，限制同一成员触发补全的频率。
  [MemberRateLimitPolicy.ChatAgentHelperCompletions]: { limit: 10, seconds: 60 },
  // 音频转写，限制同一成员提交语音识别任务的频率。
  [MemberRateLimitPolicy.Transcriptions]: { limit: 1, seconds: 1 },
  // 兑换优惠券，避免同一成员并发重复核销。
  [MemberRateLimitPolicy.RedeemCoupon]: { limit: 1, seconds: 1 },
  // 管理端退款；rootkey 请求按订单所属成员归组。
  [MemberRateLimitPolicy.RefundBill]: { limit: 1, seconds: 1 },
  // 创建支付订单，避免同一成员短时间重复下单。
  [MemberRateLimitPolicy.CreateBill]: { limit: 1, seconds: 1 },
  // 导出团队成员列表。
  [MemberRateLimitPolicy.ExportMembers]: { limit: 1, seconds: 60 },
  // 轮询支付结果，允许前端在一分钟内持续查询。
  [MemberRateLimitPolicy.CheckPayResult]: { limit: 60, seconds: 60 },
  // 导出用量明细。
  [MemberRateLimitPolicy.ExportUsage]: { limit: 1, seconds: 60 },
  // 导出知识库集合数据。
  [MemberRateLimitPolicy.ExportDataset]: { limit: 1, seconds: 60 },
  // 下载知识库原始文件 ZIP；与数据块 CSV 导出使用独立额度。
  [MemberRateLimitPolicy.DownloadDatasetArchive]: { limit: 1, seconds: 60 },
  // 导出应用对话日志。
  [MemberRateLimitPolicy.ExportChatLogs]: { limit: 1, seconds: 60 },
  // 模型与渠道重型批量写操作（渠道上游模型批量导入、团队/个人模型引用批量替换），按成员限流 QPS=2。
  [MemberRateLimitPolicy.ModelManageMutate]: { limit: 2, seconds: 1 },
  // 模型与渠道外部穿透与大表查询（上游模型探测预览、AI Proxy 渠道日志/详情/监控），按成员限流 QPS=2。
  [MemberRateLimitPolicy.ModelManageQuery]: { limit: 2, seconds: 1 },
  // 模型连通性测试（兼容渠道批量测试弹窗 5 并发），单成员独立限流 QPS=5。
  [MemberRateLimitPolicy.ModelTest]: { limit: 5, seconds: 1 }
} satisfies Record<MemberRateLimitPolicy, { limit: number; seconds: number }>;

const memberRateLimit = defineRateLimitInterface<MemberRateLimitParams>({
  scene: RateLimitSceneEnum.Member,
  policy: ({ policy }) => policy,
  failureMode: 'open',
  getKeySegments: ({ memberId }) => ['member', normalizeEntityId(String(memberId))],
  getLimit: ({ policy }) => memberRateLimitConfig[policy].limit,
  getWindowSeconds: ({ policy }) => memberRateLimitConfig[policy].seconds,
  createError: () => ERROR_ENUM.tooManyRequest
});

/** 按受约束的成员业务策略消费额度，超限时抛出统一请求频繁错误。 */
export const assertMemberRateLimit = memberRateLimit.assert;
