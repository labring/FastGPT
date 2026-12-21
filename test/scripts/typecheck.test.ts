import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

    // 4. 在基线之上提交了新的 pro 错误测试（即便主仓尚未更新 pro 指针）→ 必须检出并阻断。
    execFileSync('git', ['checkout', '-q', baseProSha], { cwd: proDir, env: gitEnv });
    writeFileSync(path.join(proDir, 'test/ahead.test.ts'), 'export const bad: string = 123;\n');
    execFileSync('git', ['add', 'test/ahead.test.ts'], { cwd: proDir, env: gitEnv });
    gitCommit(proDir, 'ahead broken pro test');
    const aheadFail = runDiff();
    expect(aheadFail.status).toBe(1);
    expect(aheadFail.stderr).toContain('pro/test/ahead.test.ts');
    expect(aheadFail.stderr).toMatch(/TS2322/);

    // 5. 主仓已更新 pro 指针但本地 pro 检出落后于基线 → 明确报错，不静默漏检。
    execFileSync('git', ['add', 'pro'], { cwd: mainRepo, env: gitEnv });
    gitCommit(mainRepo, 'bump pro pointer');
    execFileSync('git', ['checkout', '-q', oldProSha], { cwd: proDir, env: gitEnv });
    const staleMovedFail = runDiff();
    expect(staleMovedFail.status).toBe(1);
    expect(staleMovedFail.stderr).toContain('请先同步 pro 子模块后重试');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
