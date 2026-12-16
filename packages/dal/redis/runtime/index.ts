export {
  closeRedisRuntime,
  closeStreamRedisRuntime,
  configureRedisRuntime,
  configureStreamRedisRuntime,
  RedisRuntime,
  getConfiguredRedisRuntime,
  getConfiguredStreamRedisRuntime,
  getRedisRuntime,
  getStreamRedisRuntime,
  hasSeparateStreamRedisRuntime
} from './connection';
export type {
  RedisBeforeCloseHook,
  RedisClientFactory,
  RedisConnectionSnapshot,
  RedisEndpoint,
  RedisRuntimeLogger,
  RedisRuntimeOptions
} from './connection';
export type {
  RedisClient,
  RedisConnectionRole,
  RedisConnectionState,
  RedisRuntimeHealthMetric,
  RedisRuntimeMetrics,
  RedisRuntimeShutdownMetric
} from '../types';
export { RedisConfigurationError, parseRedisConnectionConfig } from './config';
export type { RedisConnectionConfig } from './config';
export {
  FiniteNumberSchema,
  NonNegativeSafeIntegerSchema,
  PositiveSafeIntegerSchema
} from './schema';
export {
  isRedisOperationError,
  RedisInvalidArgumentError,
  RedisInvalidResponseError,
  RedisOperationError,
  RedisOperationExecutionError,
  RedisOperationTimeoutError
} from './errors';
export type { RedisOperationErrorCode, RedisOperationOutcome, RedisOperationRole } from './errors';
export {
  asRedisLogicalKey,
  createChildRedisScanPattern,
  createRedisLogicalKey,
  FASTGPT_REDIS_PREFIX,
  toLogicalRedisKey,
  toPhysicalRedisKey
} from './keyspace';
export type { RedisLogicalKey, RedisPhysicalKey } from './keyspace';
