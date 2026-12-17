import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildParallelArgs,
  getConfigNames,
  groupTestsByConfig
} from '../../scripts/test/light.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('test:light', () => {
  it('同一 workspace 的单元测试和集成测试按各自配置分组', () => {
    const groups = groupTestsByConfig([
      'packages/service/test/worker/utils.test.ts',
      'packages/service/test/integrations/vectorDB/pg/index.integration.test.ts'
    ]);

    expect(groups).toHaveLength(2);
    expect(
      groups.some(({ configPath }) => configPath.endsWith('packages/service/vitest.config.ts'))
    ).toBe(true);
    expect(
      groups.some(({ configPath }) =>
        configPath.endsWith('packages/service/vitest.integration.config.ts')
      )
    ).toBe(true);
  });

  it('将 L0 纯内存单测（*.unit.test.ts）优先路由到零数据库 vitest.unit.config.ts', () => {
    expect(getConfigNames('packages/service/test/support/demo/service.unit.test.ts')[0]).toBe(
      'vitest.unit.config.ts'
    );
  });

  it('单/双文件维持单 worker，目录或 >=3 文件交由所属配置决策，并尊重显式 worker/并行参数', () => {
    const appRoot = path.join(REPO_ROOT, 'projects/app');

    expect(
      buildParallelArgs({
        workspaceRoot: appRoot,
        testPaths: ['test/env.test.ts']
      })
    ).toEqual(['--maxWorkers=1', '--no-fileParallelism']);

    // 目录与 >=3 文件不强塞 --fileParallelism，尊重集成 / Sandbox / Pro 配置的 fileParallelism: false
    expect(
      buildParallelArgs({
        workspaceRoot: appRoot,
        testPaths: ['test/pageComponents/app/detail/Edit']
      })
    ).toEqual([]);

    expect(
      buildParallelArgs({
        workspaceRoot: appRoot,
        testPaths: ['a.test.ts', 'b.test.ts', 'c.test.ts']
      })
    ).toEqual([]);

    // 显式参数（含 --fileParallelism=false 与百分比 --maxWorkers=50%）均透传不覆写
    expect(
      buildParallelArgs({
        workspaceRoot: appRoot,
        testPaths: ['test/env.test.ts'],
        vitestArgs: ['--fileParallelism=false']
      })
    ).toEqual([]);

    expect(
      buildParallelArgs({
        workspaceRoot: appRoot,
        testPaths: ['test/env.test.ts'],
        vitestArgs: ['--maxWorkers=50%']
      })
    ).toEqual([]);
  });
});
