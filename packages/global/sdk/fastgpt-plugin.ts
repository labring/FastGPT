import * as sdkClient from '@fastgpt-plugin/sdk-client';
import type {
  PluginServiceFeaturesType as BasePluginServiceFeaturesType,
  ToolDetailType as BaseToolDetailType,
  ToolListItemType as BaseToolListItemType
} from '@fastgpt-plugin/sdk-client';
import z from 'zod';
import {
  isPluginServerVersionCompatible as fallbackIsPluginServerVersionCompatible,
  isValidPluginServerVersionRange as fallbackIsValidPluginServerVersionRange,
  normalizePluginServerVersion as fallbackNormalizePluginServerVersion,
  PluginEnginesSchema as fallbackPluginEnginesSchema,
  type PluginEnginesType
} from './fastgpt-plugin-engines';

export * from '@fastgpt-plugin/sdk-client';

export {
  PluginPermissionEnum,
  PluginPermissionEnumSchema,
  FastGPTPluginClient
} from '@fastgpt-plugin/sdk-client';

export const PluginPermissionListSchema = z.array(sdkClient.PluginPermissionEnumSchema);

// 优先委派给新版 @fastgpt-plugin/sdk-client 导出的 SSOT 实现；待 npm 升级后可移除 fallback。
const sdkClientRecord: Record<string, unknown> = sdkClient;

const isZodSchemaLike = (value: unknown): value is typeof fallbackPluginEnginesSchema =>
  typeof value === 'object' && value !== null && 'safeParse' in value && 'parse' in value;

const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === 'function';

export const PluginEnginesSchema: typeof fallbackPluginEnginesSchema = isZodSchemaLike(
  sdkClientRecord.PluginEnginesSchema
)
  ? sdkClientRecord.PluginEnginesSchema
  : fallbackPluginEnginesSchema;
export type { PluginEnginesType };

const sdkNormalizeVersion = sdkClientRecord.normalizePluginServerVersion;
export const normalizePluginServerVersion: typeof fallbackNormalizePluginServerVersion =
  isCallable(sdkNormalizeVersion)
    ? (raw) => {
        const result = sdkNormalizeVersion(raw);
        return typeof result === 'string' ? result : undefined;
      }
    : fallbackNormalizePluginServerVersion;

const sdkIsValidRange = sdkClientRecord.isValidPluginServerVersionRange;
export const isValidPluginServerVersionRange: typeof fallbackIsValidPluginServerVersionRange =
  isCallable(sdkIsValidRange)
    ? (range) => Boolean(sdkIsValidRange(range))
    : fallbackIsValidPluginServerVersionRange;

const sdkIsCompatible = sdkClientRecord.isPluginServerVersionCompatible;
export const isPluginServerVersionCompatible: typeof fallbackIsPluginServerVersionCompatible =
  isCallable(sdkIsCompatible)
    ? (input) => Boolean(sdkIsCompatible(input))
    : fallbackIsPluginServerVersionCompatible;

export type PluginServiceFeaturesType = BasePluginServiceFeaturesType & {
  version?: string;
};

export type ToolDetailType = BaseToolDetailType & {
  engines?: PluginEnginesType;
};

export type ToolListItemType = BaseToolListItemType & {
  engines?: PluginEnginesType;
};
