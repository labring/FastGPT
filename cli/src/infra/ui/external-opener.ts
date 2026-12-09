import { spawn } from 'node:child_process';

const isSafeExternalUrl = (targetUrl: string): boolean => {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

/**
 * 调用系统默认程序打开本地文件（用于 2FA 图形验证码预览），失败不阻断流程。
 * Windows 下直接调用 `explorer.exe` 绕过 `cmd.exe` 命令解析，避免路径元字符注入风险。
 */
export function openExternalFile(targetPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const { command, args } = (() => {
      if (process.platform === 'darwin') {
        return { command: 'open', args: [targetPath] };
      }
      if (process.platform === 'win32') {
        return { command: 'explorer.exe', args: [targetPath] };
      }
      return { command: 'xdg-open', args: [targetPath] };
    })();

    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true
    });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

/**
 * 调用系统默认浏览器打开 OAuth 授权链接，严格校验协议白名单（仅 https 或本机回环 http）
 * 并避免经由 shell 执行，杜绝命令注入；拉起失败时返回 false 由调用方引导手动打开链接。
 */
export function openExternalUrl(targetUrl: string): Promise<boolean> {
  if (!isSafeExternalUrl(targetUrl)) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const { command, args } = (() => {
      if (process.platform === 'darwin') {
        return { command: 'open', args: [targetUrl] };
      }
      if (process.platform === 'win32') {
        return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', targetUrl] };
      }
      return { command: 'xdg-open', args: [targetUrl] };
    })();

    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true
    });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}
