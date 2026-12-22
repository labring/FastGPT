import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  McpAppSchema,
  McpCreateBodySchema,
  McpUpdateBodySchema
} from '@fastgpt/global/openapi/support/mcpServer/api';
import { nullishToDefault } from '../../parse';
import type { DbSession } from '../../types';

/**
 * MCP Key 绑定应用读契约 Schema。
 *
 * 兼容历史版本（如 v4.9.6）允许缺省或为 `null` 的 `appName` / `toolName` / `description`：
 * `appName` 归一为 `undefined`，`toolName` 与 `description` 归一为 `''`，保留旧发布项的管理与删除能力。
 */
export const McpKeyAppReadSchema = z.object({
  appId: EntityIdSchema,
  appName: optionalNullToUndefined(z.string()),
  toolName: nullishToDefault(z.string(), ''),
  description: nullishToDefault(z.string(), '')
});
export type McpKeyAppDTO = z.infer<typeof McpKeyAppReadSchema>;

/**
 * McpKey 读路径归一化基准 Schema。
 *
 * 历史记录可能缺少 `authProxy` / `apps` 或存为 `null`，在读边界统一归约为 `false` 与空数组，
 * 避免存量文档触发 `DbRecordCorruptedError` 或阻塞列表读取。
 */
export const McpKeyReadSchema = z.object({
  _id: EntityIdSchema,
  name: z.string(),
  key: z.string(),
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  authProxy: nullishToDefault(z.boolean(), false),
  apps: nullishToDefault(z.array(McpKeyAppReadSchema), () => [])
});
export type McpKeyDTO = z.infer<typeof McpKeyReadSchema>;

/** 对话来源名称解析窄读契约（仅返回主键与名称，避免读取访问密钥与完整绑定列表）。 */
export const McpKeyNameReadSchema = McpKeyReadSchema.pick({
  _id: true,
  name: true
});
export type McpKeyNameDTO = z.infer<typeof McpKeyNameReadSchema>;

/**
 * 同步删除预检 `countByTeamAndApps` 单次调用允许传入的有效去重应用 ID 上限。
 * 调用方需先满足同步删除的父子行总量上限；仓储将整组输入放在同一条聚合查询内一次统计，
 * 避免按 500 分片导致的跨片不同快照与逐 Key 行回传放大。
 */
export const MAX_MCP_KEY_DELETE_IMPACT_APP_IDS = 1000;

/**
 * 按团队与多个应用 ID 统计 MCP Key 与绑定应用子行清理量（供同步删前限额校验）：
 * `keyCount` 为整组输入命中范围内的唯一父 Key 数，`appRefCount` 为实际匹配的绑定子行总数
 * （同一 Key 重复绑定同一应用按真实条数累计）。
 */
export const McpKeyDeleteImpactReadSchema = z.object({
  keyCount: z.number().int().nonnegative(),
  appRefCount: z.number().int().nonnegative()
});
export type McpKeyDeleteImpactDTO = z.output<typeof McpKeyDeleteImpactReadSchema>;

/** MCP Key 绑定应用写契约 Schema（派生自共享 `McpAppSchema`，仅覆盖 `appId` 的 24-hex 小写归一化）。 */
export const McpKeyAppWriteSchema = McpAppSchema.extend({
  appId: EntityIdStringSchema
});
export type McpKeyAppWriteInput = z.input<typeof McpKeyAppWriteSchema>;

/** 创建 MCP Key 严格写契约。 */
export const CreateMcpKeyWriteSchema = z.object({
  name: McpCreateBodySchema.shape.name,
  key: z.string().min(1).optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  authProxy: z.boolean().default(false),
  apps: z.array(McpKeyAppWriteSchema).default([])
});
export type CreateMcpKeyWriteInput = z.input<typeof CreateMcpKeyWriteSchema>;

/** 更新 MCP Key 严格写契约（支持局部更新 `name` / `authProxy` / `apps`）。 */
export const UpdateMcpKeyWriteSchema = z.object({
  name: McpUpdateBodySchema.shape.name,
  authProxy: z.boolean().optional(),
  apps: z.array(McpKeyAppWriteSchema).optional()
});
export type UpdateMcpKeyWriteInput = z.input<typeof UpdateMcpKeyWriteSchema>;

export type McpKeyRepository = {
  findById: (params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<McpKeyDTO | null>;
  findByKey: (params: {
    key: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<McpKeyDTO | null>;
  listByScope: (params: {
    teamId: string;
    tmbId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<McpKeyDTO[]>;
  findNamesByTeamAppAndIds: (params: {
    teamId: string;
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<McpKeyNameDTO[]>;
  countByMember: (params: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<number>;
  create: (params: { data: CreateMcpKeyWriteInput; tx?: DbSession }) => Promise<McpKeyDTO>;
  updateById: (params: {
    id: string;
    teamId?: string;
    data: UpdateMcpKeyWriteInput;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteById: (params: { id: string; teamId?: string; tx?: DbSession }) => Promise<number>;
  deleteByMember: (params: { teamId: string; tmbId: string; tx?: DbSession }) => Promise<number>;
  removeAppsFromTeam: (params: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
  /**
   * 统计指定团队下多个应用命中的 MCP Key 清理影响（由同步删前限额校验使用）。
   * `appIds` 经 24-hex 归一与去重后最多 `MAX_MCP_KEY_DELETE_IMPACT_APP_IDS` 个，超限抛 `RangeError`；
   * 整组输入在数据库内以单条聚合查询一次统计，保证同快照口径：`keyCount` 为唯一父 Key 数，
   * `appRefCount` 为实际匹配的绑定子行总数（同一 Key 重复绑定同一应用按真实条数累计）。
   */
  countByTeamAndApps: (params: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<McpKeyDeleteImpactDTO>;
  deleteByTeam: (params: { teamId: string; tx?: DbSession }) => Promise<number>;
};
