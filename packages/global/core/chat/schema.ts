import z from 'zod';
import { fallbackEnum, fallbackNumericEnum, strictEnum } from '../../common/zod/enum';
import {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from './constants';

/** 会话来源类型严格枚举：决定物理隔离域与唯一索引前缀，读写边界均不可静默降级。 */
export const ChatSourceTypeSchema = strictEnum(ChatSourceTypeEnum, {
  reason: '会话来源类型决定资源隔离域与索引前缀，读写边界不可静默降级'
});

/** 对话来源读契约：历史渠道名称、缺失值及未知来源统一归为 unknown；显式传回退值保持名义类型与 `.unwrap().options`。 */
export const ChatSourceReadSchema = fallbackEnum(ChatSourceEnum, ChatSourceEnum.unknown);

/** 对话来源写契约：用于写入与查询筛选入参，非法值必须返回 400 而非静默落入 unknown 或放宽筛选。 */
export const ChatSourceWriteSchema = strictEnum(ChatSourceEnum, {
  reason: '对话来源写入与查询筛选必须使用受支持的渠道类型，避免脏写入或静默放宽筛选范围'
});

/**
 * 会话生成状态数字枚举读契约：未知数值回退为 `done`（1），
 * 避免回退为 `undefined` 引发前端 5 秒轮询死循环或占位加载态卡死，同时严禁产出字符串 `'unknown'`。
 */
export const ChatGenerateStatusReadSchema = fallbackNumericEnum(
  ChatGenerateStatusEnum,
  ChatGenerateStatusEnum.done
).describe('由 Redis 生成租约计算的运行状态：0=generating（生成中），1=done（空闲）');

/** 聊天附件文件类型读契约：历史或跨版本未知附件类型降级为 `unknown`，按通用可下载附件展示。 */
export const ChatFileTypeReadSchema = fallbackEnum(ChatFileTypeEnum, ChatFileTypeEnum.unknown);

/** 聊天附件文件类型写契约：草稿序列化与写边界仅接受受支持的文件类型。 */
export const ChatFileTypeWriteSchema = strictEnum(ChatFileTypeEnum, {
  reason: '聊天附件写入与草稿序列化仅接受受支持的文件类型'
});

/** 会话 ID 在创建、管理、引用和文件等入口统一最多 1024 字符；空值语义由各接口保留。 */
export const ChatIdSchema = z.string().max(1024);
