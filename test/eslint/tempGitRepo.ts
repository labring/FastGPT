import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com'
};

type TempGitRepo = {
  dir: string;
  git: (args: string[]) => string;
  write: (relPath: string, content: string) => void;
  commitAll: (message: string) => string;
};

/**
 * 绑定已有目录为临时 Git 仓库夹具（供子模块目录或底层目录复用统一 Git 与文件写入操作）。
 */
export const bindGitRepo = (dir: string): TempGitRepo => {
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...TEST_GIT_ENV
      }
    }).trim();

  const write = (relPath: string, content: string) => {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  };

  const commitAll = (message: string) => {
    git(['add', '-A']);
    git(['-c', 'commit.gpgSign=false', 'commit', '-q', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  };

  return { dir, git, write, commitAll };
};

/**
 * 在指定目录初始化一个带测试身份配置且禁用 GPG 签名的 Git 仓库。
 */
export const initGitRepo = (dir: string): TempGitRepo => {
  fs.mkdirSync(dir, { recursive: true });
  const repo = bindGitRepo(dir);
  repo.git(['init', '-q']);
  repo.git(['config', 'user.name', 'Test']);
  repo.git(['config', 'user.email', 'test@example.com']);
  repo.git(['config', 'commit.gpgSign', 'false']);
  return repo;
};

/**
 * 创建按测试生命周期自动跟踪清理的临时目录与 Git 仓库工厂。
 */
export const createTempGitRepoManager = (defaultPrefix = 'fastgpt-eslint-test-') => {
  const tempDirs: string[] = [];

  const createDir = (prefix = defaultPrefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return bindGitRepo(dir);
  };

  const createRepo = (prefix = defaultPrefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return initGitRepo(dir);
  };

  const cleanup = () => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return { createDir, createRepo, cleanup };
};
