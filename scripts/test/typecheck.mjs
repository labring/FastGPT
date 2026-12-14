import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const usage = 'pnpm typecheck:test <测试文件...> 或 pnpm typecheck:test --diff [基线分支]';
const isTestFile = (name) =>
  /\.(?:[cm]?ts|tsx)$/.test(name) &&
  (/(^|\/)(?:test|tests|__tests__)\//.test(name) || /\.(?:test|spec)\.[cm]?tsx?$/.test(name));

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** 读取基线到当前工作树的净变化，包含尚未加入索引的新测试和夹具。 */
function changedFiles(cwd, base) {
  const tracked = git(cwd, 'diff', '--name-only', '--diff-filter=ACMRT', '-z', base, '--');
  const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '-z');
  return (tracked + untracked).split('\0').filter(Boolean);
}

function diffTests(ref) {
  const base = git(root, 'merge-base', 'HEAD', ref).trim();
  const changed = changedFiles(root, base);
  const pro = path.join(root, 'pro');
  if (existsSync(path.join(pro, '.git'))) {
    const entry = git(root, 'ls-tree', base, '--', 'pro').match(/^160000 commit ([0-9a-f]+)/);
    const files = entry
      ? changedFiles(pro, entry[1])
      : git(pro, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0');
    changed.push(...files.filter(Boolean).map((name) => 'pro/' + name));
  } else if (changed.includes('pro')) {
    throw new Error('pro 指针已变化，请初始化该子模块后重试。');
  }
  return changed.filter(isTestFile);
}

/** 优先使用离测试最近的项目配置，保留同目录的测试专用配置及其路径别名。 */
function configFor(file) {
  const config = ts.findConfigFile(path.dirname(file), ts.sys.fileExists);
  if (!config) throw new Error('找不到 tsconfig.json：' + file);
  const dedicated = path.join(path.dirname(config), 'tsconfig.test.json');
  if (existsSync(dedicated)) return dedicated;
  const typeTests = path.join(path.dirname(config), 'tsconfig.typecheck-tests.json');
  return file.endsWith('.typecheck.ts') && existsSync(typeTests) ? typeTests : config;
}

const diagnosticHost = {
  getCanonicalFileName: (file) => file,
  getCurrentDirectory: () => root,
  getNewLine: () => '\n'
};

/** 使用原配置中的环境声明解析依赖，仅报告配置和选中测试文件的诊断。 */
function checkGroup(config, files) {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    config,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(ts.formatDiagnostic(diagnostic, diagnosticHost));
      }
    }
  );
  const program = ts.createProgram({
    // Vitest 配置、项目源文件也可能引入 Node 类型或模块扩充，保留原项目上下文。
    rootNames: [...new Set([...parsed.fileNames, ...files])],
    options: {
      ...parsed.options,
      noEmit: true,
      skipLibCheck: parsed.options.skipLibCheck && !files.some((file) => /\.d\.[cm]?ts$/.test(file))
    },
    projectReferences: parsed.projectReferences
  });
  const diagnostics = [
    ...parsed.errors.filter((diagnostic) => diagnostic.code !== 18003),
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics()
  ];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error('TypeScript 未载入文件：' + file);
    diagnostics.push(
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source)
    );
  }
  if (diagnostics.length) process.stderr.write(ts.formatDiagnostics(diagnostics, diagnosticHost));
  return diagnostics.length;
}

function main(args) {
  const diff = args[0] === '--diff';
  if (
    !args.length ||
    (diff && args.length > 2) ||
    args.slice(diff ? 1 : 0).some((arg) => arg.startsWith('-'))
  ) {
    throw new Error(usage);
  }
  const inputs = diff ? diffTests(args[1] ?? 'upstream/main') : args;
  const groups = new Map();
  for (const file of new Set(inputs.map((name) => path.resolve(root, name)))) {
    const name = path.relative(root, file).split(path.sep).join('/');
    if (name.startsWith('../') || !isTestFile(name) || !statSync(file).isFile()) {
      throw new Error('需要仓库内的 TypeScript 测试或夹具文件：' + name);
    }
    const config = configFor(file);
    if (!groups.has(config)) groups.set(config, []);
    groups.get(config).push(file);
  }
  if (!groups.size) console.log('[typecheck:test] 没有改动的 TypeScript 测试或夹具。');
  for (const [config, files] of groups) {
    console.log('[typecheck:test] %s · %d 个文件', path.relative(root, config), files.length);
    if (checkGroup(config, files)) process.exitCode = 1;
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error('[typecheck:test]', error.message);
  process.exitCode = 1;
}
