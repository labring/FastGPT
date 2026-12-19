import { createOceanBaseTtlRegistry } from './types';

/**
 * 开源主仓（`core`）OceanBase 声明式 TTL 分批清理注册表。
 *
 * - WP 2.3a 阶段保持空注册表（零生产表扫描与 Redis 抢锁开销）；
 * - 待 Phase 1B 实体表全部合入后，由 WP 2.3b 集中声明并挂接有效 TTL 业务表策略；
 * - 本文件保持纯声明（零驱动与 Redis 导入副作用），供运行期调度器与单测复用。
 */
export const coreOceanBaseTtlRegistry = createOceanBaseTtlRegistry([]);
