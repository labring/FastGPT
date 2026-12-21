import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('从工作树发现未跟踪夹具，保留项目类型扩充并检出错误的替身', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'fastgpt-test-types-'));
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const script = 'scripts/test/typecheck.mjs';
  const run = () =>
    spawnSync(process.execPath, [script, '--diff', 'HEAD'], {
      cwd: fixture,
      encoding: 'utf8'
    });

  try {
    for (const dir of ['scripts/test', 'node_modules', 'test']) {
      mkdirSync(path.join(fixture, dir), { recursive: true });
    }
    copyFileSync(path.join(repoRoot, script), path.join(fixture, script));
    symlinkSync(
      path.join(repoRoot, 'node_modules/typescript'),
      path.join(fixture, 'node_modules/typescript'),
      'junction'
    );
    writeFileSync(path.join(fixture, '.gitignore'), 'node_modules/\n');
    writeFileSync(
      path.join(fixture, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, skipLibCheck: true },
        include: ['context.ts']
      })
    );
    writeFileSync(
      path.join(fixture, 'context.ts'),
      'export {}; declare global { interface TestContext { message: string } }'
    );
    execFileSync('git', ['init', '-q'], { cwd: fixture });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'core.hooksPath=unused-hooks',
        'commit',
        '--no-gpg-sign',
        '--allow-empty',
        '-qm',
        'baseline'
      ],
      { cwd: fixture }
    );

    const mock = path.join(fixture, 'test/my fixture.ts');
    writeFileSync(mock, "export const ctx: TestContext = { message: 'ok' };");
    const green = run();
    expect(green.status, green.stderr).toBe(0);
    expect(green.stdout).toContain('tsconfig.json');

    writeFileSync(mock, 'export const ctx: TestContext = {};');
    const red = run();
    expect(red.status).toBe(1);
    expect(red.stderr).toContain('my fixture.ts');
    expect(red.stderr).toMatch(/TS2741.*message/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it('未显式指定基线时自动回退 origin/main，兼容未同步的 pro 子模块并拦截 pro 真实错误', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'fastgpt-test-types-sub-'));
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const script = 'scripts/test/typecheck.mjs';
  const gitEnv = { ...process.env, GIT_ALLOW_PROTOCOL: 'file' };
  const gitCommit = (cwd: string, msg: string) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'core.hooksPath=unused-hooks',
        'commit',
        '--no-gpg-sign',
        '--allow-empty',
        '-qm',
        msg
      ],
      { cwd, env: gitEnv }
    );

  try {
    // 1. 构造含三条路径的 pro 源仓库：落后旧提交、分叉旧分支（模拟 squash 合并前）、以及修复后的基线提交。
    const proOrigin = path.join(fixture, '_pro_origin');
    mkdirSync(path.join(proOrigin, 'test'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: proOrigin, env: gitEnv });
    writeFileSync(
      path.join(proOrigin, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } })
    );
    writeFileSync(path.join(proOrigin, 'test/a.test.ts'), 'export const n: number = "broken";\n');
    execFileSync('git', ['add', '.'], { cwd: proOrigin, env: gitEnv });
    gitCommit(proOrigin, 'old broken pro test');
    const oldProSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: proOrigin,
      encoding: 'utf8'
    }).trim();

    execFileSync('git', ['checkout', '-q', '-b', 'legacy-squash'], { cwd: proOrigin, env: gitEnv });
    writeFileSync(
      path.join(proOrigin, 'test/legacy.test.ts'),
      'export const legacy: number = "stale";\n'
    );
    execFileSync('git', ['add', '.'], { cwd: proOrigin, env: gitEnv });
    gitCommit(proOrigin, 'diverged legacy pro branch');
    const divergedProSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: proOrigin,
      encoding: 'utf8'
    }).trim();

    execFileSync('git', ['checkout', '-q', '-'], { cwd: proOrigin, env: gitEnv });
    writeFileSync(path.join(proOrigin, 'test/a.test.ts'), 'export const n: number = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: proOrigin, env: gitEnv });
    gitCommit(proOrigin, 'fixed pro test');
    const baseProSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: proOrigin,
      encoding: 'utf8'
    }).trim();

    // 2. 构造主仓库并挂载 pro 子模块（基线指向修复后的提交，模拟 origin/main）。
    const mainRepo = path.join(fixture, 'main');
    for (const dir of ['scripts/test', 'node_modules', 'test']) {
      mkdirSync(path.join(mainRepo, dir), { recursive: true });
    }
    copyFileSync(path.join(repoRoot, script), path.join(mainRepo, script));
    symlinkSync(
      path.join(repoRoot, 'node_modules/typescript'),
      path.join(mainRepo, 'node_modules/typescript'),
      'junction'
    );
    writeFileSync(path.join(mainRepo, '.gitignore'), 'node_modules/\n');
    writeFileSync(
      path.join(mainRepo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } })
    );
    execFileSync('git', ['init', '-q'], { cwd: mainRepo, env: gitEnv });
    execFileSync(
      'git',
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', proOrigin, 'pro'],
      {
        cwd: mainRepo,
        env: gitEnv
      }
    );
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv });
    gitCommit(mainRepo, 'baseline');
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], {
      cwd: mainRepo,
      env: gitEnv
    });
    const proDir = path.join(mainRepo, 'pro');
    const runDiff = (extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [script, '--diff'], {
        cwd: mainRepo,
        encoding: 'utf8',
        env: { ...gitEnv, ...extraEnv }
      });

    // 3a. 本地 pro 检出落后于基线且工作区干净（即便处于 git hook 注入 GIT_DIR 的环境）→ 跳过 pro 检查。
    execFileSync('git', ['checkout', '-q', oldProSha], { cwd: proDir, env: gitEnv });
    const behindSkip = runDiff({ GIT_DIR: path.join(mainRepo, '.git'), GIT_PREFIX: '' });
    expect(behindSkip.status, behindSkip.stderr).toBe(0);
    expect(behindSkip.stdout).toContain('跳过 pro 检查');

    // 3b. 本地 pro 停留在分叉旧提交（非基线祖先，模拟 squash 合并残留）且工作区干净 → 跳过 pro 检查。
    execFileSync('git', ['fetch', '-q', 'origin', 'legacy-squash'], { cwd: proDir, env: gitEnv });
    execFileSync('git', ['checkout', '-q', divergedProSha], { cwd: proDir, env: gitEnv });
    const divergedSkip = runDiff();
    expect(divergedSkip.status, divergedSkip.stderr).toBe(0);
    expect(divergedSkip.stdout).toContain('跳过 pro 检查');

    // 3c. 未同步的 pro 内存在本地未提交脏改动 → 仅检查脏文件，不误报历史文件。
    writeFileSync(path.join(proDir, 'test/dirty.test.ts'), 'export const bad: string = 1;\n');
    const staleDirtyFail = runDiff();
    expect(staleDirtyFail.status).toBe(1);
    expect(staleDirtyFail.stderr).toContain('pro/test/dirty.test.ts');
    expect(staleDirtyFail.stderr).not.toContain('pro/test/legacy.test.ts');
    rmSync(path.join(proDir, 'test/dirty.test.ts'));

    // 4. 在基线之上构造 A -> B(干净) -> C(坏测试)：主仓未更新 pro 指针时也必须拦截 C 的错误测试。
    execFileSync('git', ['checkout', '-q', baseProSha], { cwd: proDir, env: gitEnv });
    writeFileSync(path.join(proDir, 'test/mid.test.ts'), 'export const mid: number = 1;\n');
    execFileSync('git', ['add', 'test/mid.test.ts'], { cwd: proDir, env: gitEnv });
    gitCommit(proDir, 'mid valid pro test');
    const midProSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: proDir,
      encoding: 'utf8'
    }).trim();

    writeFileSync(path.join(proDir, 'test/ahead.test.ts'), 'export const bad: string = 123;\n');
    execFileSync('git', ['add', 'test/ahead.test.ts'], { cwd: proDir, env: gitEnv });
    gitCommit(proDir, 'ahead broken pro test');
    const targetProSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: proDir,
      encoding: 'utf8'
    }).trim();

    const aheadFail = runDiff();
    expect(aheadFail.status).toBe(1);
    expect(aheadFail.stderr).toContain('pro/test/ahead.test.ts');
    expect(aheadFail.stderr).toMatch(/TS2322/);

    // 5. 主仓指针从 A 更新到 C 后，本地 pro 停在中间提交 B 或落后旧提交 → 均须报错中止，防止漏检 C。
    execFileSync('git', ['add', 'pro'], { cwd: mainRepo, env: gitEnv });
    gitCommit(mainRepo, 'bump pro pointer to C');

    for (const staleSha of [midProSha, oldProSha]) {
      execFileSync('git', ['checkout', '-q', staleSha], { cwd: proDir, env: gitEnv });
      const mismatchFail = runDiff();
      expect(mismatchFail.status).toBe(1);
      expect(mismatchFail.stderr).toContain(targetProSha.slice(0, 10));
      expect(mismatchFail.stderr).toContain(staleSha.slice(0, 10));
      expect(mismatchFail.stderr).toContain('请先同步 pro 子模块后重试');
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it('pre-push 钩子在同次推送多个目标时按基线去重逐一检查，不受输入顺序影响', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'fastgpt-pre-push-'));
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const script = 'scripts/test/typecheck.mjs';
  const zeroOid = '0000000000000000000000000000000000000000';
  const gitCommit = (msg: string) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'core.hooksPath=unused-hooks',
        'commit',
        '--no-gpg-sign',
        '--allow-empty',
        '-qm',
        msg
      ],
      { cwd: fixture }
    );

  try {
    for (const dir of ['scripts/test', 'node_modules', 'test', '.husky/_', 'bin']) {
      mkdirSync(path.join(fixture, dir), { recursive: true });
    }
    copyFileSync(path.join(repoRoot, script), path.join(fixture, script));
    copyFileSync(path.join(repoRoot, '.husky/pre-push'), path.join(fixture, '.husky/pre-push'));
    // 夹具内写入最小 set -e 初始化脚本，隔离宿主是否安装 husky 及 HUSKY=0 / ~/.huskyrc 干扰。
    writeFileSync(path.join(fixture, '.husky/_/husky.sh'), 'set -e\n');
    chmodSync(path.join(fixture, '.husky/pre-push'), 0o755);
    symlinkSync(
      path.join(repoRoot, 'node_modules/typescript'),
      path.join(fixture, 'node_modules/typescript'),
      'junction'
    );
    writeFileSync(path.join(fixture, '.gitignore'), 'node_modules/\nbin/\ncalls.log\n');
    writeFileSync(
      path.join(fixture, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } })
    );

    const callsLog = path.join(fixture, 'calls.log');
    const fakePnpm = path.join(fixture, 'bin/pnpm');
    writeFileSync(
      fakePnpm,
      [
        '#!/usr/bin/env sh',
        'set -e',
        `printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}`,
        'shift',
        `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(fixture, script))} "$@"`
      ].join('\n') + '\n'
    );
    chmodSync(fakePnpm, 0o755);

    // 构造三段历史：baseA(正常) -> baseB(引入坏测试 earlier.test.ts) -> headSha(新增正常 latest.test.ts)。
    execFileSync('git', ['init', '-q'], { cwd: fixture });
    writeFileSync(path.join(fixture, 'test/ok.test.ts'), 'export const ok: number = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: fixture });
    gitCommit('baseA');
    const baseA = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture,
      encoding: 'utf8'
    }).trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', baseA], { cwd: fixture });

    writeFileSync(
      path.join(fixture, 'test/earlier.test.ts'),
      'export const broken: number = "bad";\n'
    );
    execFileSync('git', ['add', 'test/earlier.test.ts'], { cwd: fixture });
    gitCommit('baseB with broken test');
    const baseB = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture,
      encoding: 'utf8'
    }).trim();

    writeFileSync(path.join(fixture, 'test/latest.test.ts'), 'export const latest: number = 2;\n');
    execFileSync('git', ['add', 'test/latest.test.ts'], { cwd: fixture });
    gitCommit('head with valid test');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture,
      encoding: 'utf8'
    }).trim();

    const runHook = (stdin: string) => {
      rmSync(callsLog, { force: true });
      const res = spawnSync(
        path.join(fixture, '.husky/pre-push'),
        ['origin', 'git@test:repo.git'],
        {
          cwd: fixture,
          encoding: 'utf8',
          input: stdin,
          env: {
            ...process.env,
            PATH: `${path.join(fixture, 'bin')}:${process.env.PATH ?? ''}`,
            GIT_DIR: path.join(fixture, '.git')
          }
        }
      );
      const calls = readFileSync(callsLog, { encoding: 'utf8', flag: 'a+' })
        .trim()
        .split('\n')
        .filter(Boolean);
      return { res, calls };
    };

    const releaseLine = `refs/heads/release/4 ${headSha} refs/heads/release/4 ${baseA}\n`;
    const versionLine = `refs/heads/v4 ${headSha} refs/heads/v4 ${baseB}\n`;
    const normalLine = `refs/heads/feat ${headSha} refs/heads/feat ${zeroOid}\n`;

    // 1. 两个维护分支按任意顺序同推，均必须检查 baseA 并检出 earlier.test.ts。
    for (const stdin of [releaseLine + versionLine, versionLine + releaseLine]) {
      const { res } = runHook(stdin);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('test/earlier.test.ts');
      expect(res.stderr).toMatch(/TS2322/);
    }

    // 2. 普通分支 + 维护分支混推，无论顺序如何均保留默认基线并阻断。
    for (const stdin of [normalLine + versionLine, versionLine + normalLine]) {
      const { res } = runHook(stdin);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('test/earlier.test.ts');
    }

    // 3. 两个维护分支共享同一基线 baseB 时去重，仅执行一次检查并通过。
    const dupClean = runHook(
      `refs/heads/release/4 ${headSha} refs/heads/release/4 ${baseB}\n` + versionLine
    );
    expect(dupClean.res.status, dupClean.res.stderr).toBe(0);
    expect(dupClean.calls).toEqual([`typecheck:test --diff ${baseB}`]);

    // 4. 非 HEAD / 标签 / 删分支 / 首次推送新维护分支 → 跳过不触发检查。
    const skipCases = runHook(
      [
        `refs/heads/other ${baseA} refs/heads/other ${zeroOid}`,
        `refs/tags/v4.0.0 ${headSha} refs/tags/v4.0.0 ${zeroOid}`,
        `(delete) ${zeroOid} refs/heads/old ${baseA}`,
        `refs/heads/v5 ${headSha} refs/heads/v5 ${zeroOid}`
      ].join('\n') + '\n'
    );
    expect(skipCases.res.status, skipCases.res.stderr).toBe(0);
    expect(skipCases.calls).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
