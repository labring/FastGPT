import { existsSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const configNames = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs'
];

export const getConfigNames = (testPath) => {
  const pathForMatching = `${testPath}${sep}`;
  const sandboxIntegrationSegment = `${sep}test${sep}integrations${sep}sandbox${sep}`;
  const integrationSegment = `${sep}test${sep}integrations${sep}`;

  if (pathForMatching.includes(sandboxIntegrationSegment)) {
    return ['vitest.sandbox.integration.config.ts', ...configNames];
  }
  if (pathForMatching.includes(integrationSegment) || testPath.endsWith('.integration.test.ts')) {
    return ['vitest.integration.config.ts', ...configNames];
  }
  if (testPath.endsWith('.unit.test.ts')) {
    return ['vitest.unit.config.ts', ...configNames];
  }
  if (testPath.endsWith('.benchmark.ts')) {
    return ['vitest.benchmark.config.ts', ...configNames];
  }

  return configNames;
};

/** Find the nearest Vitest config so each test runs in its owning workspace. */
export const findVitestConfig = (testPath) => {
  let currentDirectory = statSync(testPath).isDirectory() ? testPath : dirname(testPath);
  const candidateConfigNames = getConfigNames(testPath);

  while (currentDirectory.startsWith(repositoryRoot)) {
    const configPath = candidateConfigNames
      .map((configName) => resolve(currentDirectory, configName))
      .find(existsSync);

    if (configPath) return configPath;
    if (currentDirectory === repositoryRoot) break;
    currentDirectory = dirname(currentDirectory);
  }

  throw new Error(`No Vitest config found for: ${relative(repositoryRoot, testPath)}`);
};

/** Group paths by config to avoid unit and integration runs overwriting each other. */
export const groupTestsByConfig = (testPaths) => {
  const configTests = new Map();

  for (const inputPath of testPaths) {
    const absolutePath = resolve(repositoryRoot, inputPath);
    const repositoryRelativePath = relative(repositoryRoot, absolutePath);
    if (
      repositoryRelativePath === '..' ||
      repositoryRelativePath.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelativePath)
    ) {
      throw new Error(`Test path must be inside the repository: ${inputPath}`);
    }
    if (!existsSync(absolutePath)) {
      throw new Error(`Test path does not exist: ${inputPath}`);
    }

    const configPath = findVitestConfig(absolutePath);
    const workspaceRoot = dirname(configPath);
    const configGroup = configTests.get(configPath) ?? {
      workspaceRoot,
      configPath,
      testPaths: []
    };
    configGroup.testPaths.push(relative(workspaceRoot, absolutePath));
    configTests.set(configPath, configGroup);
  }

  return [...configTests.values()];
};

const getLocalMaxWorkers = () => {
  const raw = process.env.FASTGPT_TEST_MAX_WORKERS;
  if (raw?.endsWith('%')) return raw;
  const parsed = Number(raw);
  if (raw && Number.isFinite(parsed) && parsed > 0) return String(parsed);
  return String(Math.max(1, Math.floor(availableParallelism() / 2)));
};

/**
 * 传入目录或 3 个及以上测试文件时自动启用文件级并行，避免局部目录回归被迫退化为单线程；
 * 单文件或双文件场景维持单 worker，消除多余线程池冷启动开销。
 *
 * @param {{ workspaceRoot: string; testPaths: string[]; vitestArgs?: string[] }} options
 * @returns {string[]}
 */
export const buildParallelArgs = ({ workspaceRoot, testPaths, vitestArgs = [] }) => {
  const hasExplicitWorkerArg = vitestArgs.some(
    (arg) =>
      arg.startsWith('--maxWorkers') ||
      arg === '--fileParallelism' ||
      arg === '--no-fileParallelism'
  );
  if (hasExplicitWorkerArg) {
    return [];
  }

  const isMultiFileTarget =
    testPaths.length >= 3 ||
    testPaths.some((testPath) => {
      const target = resolve(workspaceRoot, testPath);
      return existsSync(target) && statSync(target).isDirectory();
    });

  if (isMultiFileTarget) {
    return ['--fileParallelism', `--maxWorkers=${getLocalMaxWorkers()}`];
  }

  return ['--maxWorkers=1', '--no-fileParallelism'];
};

const runWorkspaceTests = ({ workspaceRoot, configPath, testPaths, vitestArgs }) =>
  new Promise((resolvePromise, rejectPromise) => {
    const parallelArgs = buildParallelArgs({ workspaceRoot, testPaths, vitestArgs });
    const child = spawn(
      'pnpm',
      [
        'exec',
        'vitest',
        'run',
        '--config',
        basename(configPath),
        '--coverage.enabled=false',
        ...parallelArgs,
        ...testPaths,
        ...vitestArgs
      ],
      {
        cwd: workspaceRoot,
        env: process.env,
        stdio: 'inherit'
      }
    );

    child.once('error', rejectPromise);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }

      rejectPromise(
        new Error(
          signal ? `Vitest terminated by signal ${signal}` : `Vitest exited with code ${code ?? 1}`
        )
      );
    });
  });

const run = async (args) => {
  const separatorIndex = args.indexOf('--');
  const testPaths = args.slice(0, separatorIndex === -1 ? undefined : separatorIndex);
  const vitestArgs = separatorIndex === -1 ? [] : args.slice(separatorIndex + 1);
  if (testPaths.length === 0) {
    throw new Error('Usage: pnpm test <test-file-or-directory> [...] [-- <vitest-options>]');
  }

  for (const configGroup of groupTestsByConfig(testPaths)) {
    await runWorkspaceTests({ ...configGroup, vitestArgs });
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await run(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
