import { spawn } from 'node:child_process';
import { isLoopbackHost } from '../../shared/url';

const EARLY_EXIT_PROBE_MS = 120;

const isSafeExternalUrl = (targetUrl: string, allowInsecureHttp = false): boolean => {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && (allowInsecureHttp || isLoopbackHost(parsed.hostname))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * 以脱离终端方式拉起系统命令（禁 shell 防注入），并做短时退出探测：
 * 若命令（如 WSL2 无浏览器下的 xdg-open）在 120ms 内立即以非零退出，返回 false 以便提示手动打开。
 */
const spawnDetached = (command: string, args: string[]): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true
    });

    let probeTimer: NodeJS.Timeout | undefined;
    child.once('error', () => {
      if (probeTimer) clearTimeout(probeTimer);
      finish(false);
    });
    child.once('exit', (code) => {
      if (probeTimer) clearTimeout(probeTimer);
      finish(code === 0);
    });
    child.once('spawn', () => {
      probeTimer = setTimeout(() => {
        child.unref();
        finish(true);
      }, EARLY_EXIT_PROBE_MS);
      probeTimer.unref?.();
    });
  });

/**
 * 调用系统默认程序打开本地文件（用于 2FA 图形验证码预览），失败不阻断流程。
 * Windows 下直接调用 `explorer.exe` 绕过 `cmd.exe` 命令解析，避免路径元字符注入风险。
 */
export function openExternalFile(targetPath: string): Promise<boolean> {
  if (process.platform === 'darwin') {
    return spawnDetached('open', [targetPath]);
  }
  if (process.platform === 'win32') {
    return spawnDetached('explorer.exe', [targetPath]);
  }
  return spawnDetached('xdg-open', [targetPath]);
}

/**
 * 调用系统默认浏览器打开 OAuth 授权链接，严格校验协议白名单（https、回环 http 或显式放行的 http）
 * 并避免经由 shell 执行，杜绝命令注入；拉起失败时返回 false 由调用方引导手动打开链接。
 */
export function openExternalUrl(
  targetUrl: string,
  options?: { allowInsecureHttp?: boolean }
): Promise<boolean> {
  if (!isSafeExternalUrl(targetUrl, options?.allowInsecureHttp === true)) {
    return Promise.resolve(false);
  }
  if (process.platform === 'darwin') {
    return spawnDetached('open', [targetUrl]);
  }
  if (process.platform === 'win32') {
    return spawnDetached('rundll32.exe', ['url.dll,FileProtocolHandler', targetUrl]);
  }
  return spawnDetached('xdg-open', [targetUrl]);
}
