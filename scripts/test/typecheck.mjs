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

// 在 git hook（如 pre-push）内执行时，git 会注入指向主仓的 GIT_DIR 等环境变量，
// 导致对 pro 子模块执行 git 命令时误读主仓对象库和索引；按 cwd 独立发现仓库。
const gitLocalEnvVars = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE'
]);
const cleanGitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !gitLocalEnvVars.has(key))
);

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    env: cleanGitEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });

const gitOk = (cwd, ...args) => {
  try {
    execFileSync('git', args, { cwd, env: cleanGitEnv, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const lsTreeCommit = (cwd, ref, subPath) =>
  git(cwd, 'ls-tree', ref, '--', subPath).match(/^160000 commit ([0-9a-f]+)/)?.[1] ?? null;

/** 未显式指定基线时依次回退 upstream/main -> origin/main，兼容个人 fork 与直接克隆。 */
function resolveBaseRef(explicitRef) {
  if (explicitRef) return explicitRef;
  for (const candidate of ['upstream/main', 'origin/main']) {
    if (gitOk(root, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`)) {
      return candidate;
    }
  }
  throw new Error('找不到默认基线分支（upstream/main 或 origin/main），请显式传入基线分支。');
}

/** 读取基线到当前工作树的净变化，包含尚未加入索引的新测试和夹具。 */
function changedFiles(cwd, base) {
  const tracked = git(cwd, 'diff', '--name-only', '--diff-filter=ACMRT', '-z', base, '--');
  const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '-z');
  return (tracked + untracked).split('\0').filter(Boolean);
}

/**
 * 收集 pro 子模块内真实改动的测试文件。
 * 若主仓未改 pro 指针且本地 pro 检出并非基于当前基线往前演进（例如 rebase 后未 submodule update，
 * 或仍停留在历史 squash 合并前的旧提交），干净工作区直接跳过，脏工作区仅检查 pro 相对 HEAD 的本地改动，
 * 避免反向 diff 出大量历史测试误报。
 */
function diffProFiles(base, changedInRoot) {
  const pro = path.join(root, 'pro');
  if (!existsSync(path.join(pro, '.git'))) {
    if (changedInRoot.includes('pro')) {
      throw new Error('pro 指针已变化，请初始化该子模块后重试。');
    }
    return [];
  }

  const basePro = lsTreeCommit(root, base, 'pro');
  if (!basePro) {
    return git(pro, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
      .split('\0')
      .filter(Boolean)
      .map((name) => 'pro/' + name);
  }

  const headPro = lsTreeCommit(root, 'HEAD', 'pro');
  const proHead = git(pro, 'rev-parse', 'HEAD').trim();
  const proDirty = git(pro, 'status', '--porcelain').trim().length > 0;
  const hasBaseCommit = gitOk(pro, 'cat-file', '-e', `${basePro}^{commit}`);

  if (headPro === basePro) {
    if (proHead !== basePro) {
      const isAheadOfBase =
        hasBaseCommit && gitOk(pro, 'merge-base', '--is-ancestor', basePro, proHead);
      if (!isAheadOfBase) {
        if (!proDirty) {
          console.log('[typecheck:test] pro 子模块未同步到当前基线且无本地改动，跳过 pro 检查。');
          return [];
        }
        console.log('[typecheck:test] pro 子模块未同步到当前基线，仅检查 pro 本地未提交改动。');
        return changedFiles(pro, 'HEAD').map((name) => 'pro/' + name);
      }
    }
  } else {
    if (!headPro) return [];
    // 主仓指针已变动时必须与目标指针一致，防止本地检出停在落后或中间提交导致漏检。
    if (proHead !== headPro) {
      throw new Error(
        `pro 指针已更新到 ${headPro.slice(0, 10)}，但本地 pro 检出在 ${proHead.slice(0, 10)}，请先同步 pro 子模块后重试。`
      );
    }
  }

  if (!hasBaseCommit) {
    throw new Error(
      `pro 子模块缺少基线提交 ${basePro.slice(0, 10)}，请先更新或 fetch pro 子模块。`
    );
  }

  const proBase = gitOk(pro, 'merge-base', 'HEAD', basePro)
    ? git(pro, 'merge-base', 'HEAD', basePro).trim()
    : basePro;
  return changedFiles(pro, proBase).map((name) => 'pro/' + name);
}

function diffTests(explicitRef) {
  const ref = resolveBaseRef(explicitRef);
  const base = git(root, 'merge-base', 'HEAD', ref).trim();
  const changed = changedFiles(root, base);
  changed.push(...diffProFiles(base, changed));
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
  const inputs = diff ? diffTests(args[1]) : args;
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
