import { spawn } from 'node:child_process';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const PNPM_BIN = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

/** 通过对外正式静默入口 `pnpm --silent db:ob:inspect` 运行子进程并收集退出码与输出。 */
export const runFormalInspectCliSubprocess = ({
  args,
  env
}: {
  args: readonly string[];
  env?: Record<string, string | undefined>;
}) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.OCEANBASE_DB_URI;
    delete childEnv.OCEANBASE_LOG_DB_URI;
    delete childEnv.OCEANBASE_URL;
    delete childEnv.SEEKDB_URL;
    if (env !== undefined) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
          delete childEnv[key];
        } else {
          childEnv[key] = value;
        }
      }
    }

    const child = spawn(PNPM_BIN, ['--silent', 'db:ob:inspect', '--', ...args], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
