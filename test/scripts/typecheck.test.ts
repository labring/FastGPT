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
