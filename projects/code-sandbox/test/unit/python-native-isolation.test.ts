import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { PythonIsolatedRunner } from '../../src/isolated/python-isolated-runner';
import {
  PYTHON_SANDBOX_GID,
  PYTHON_SANDBOX_ROOT,
  PYTHON_SANDBOX_UID,
  shouldEnablePythonNativeIsolation
} from '../../src/isolated/python-isolation-config';

vi.unmock('../../src/isolated/python-isolation-config');

const nativeLibraryPath = join(process.cwd(), 'dist', 'fastgpt_python_sandbox.so');
const shouldRunNativeIsolation =
  shouldEnablePythonNativeIsolation() && existsSync(nativeLibraryPath);

/**
 * 直接验证 Go native 隔离库，而不是通过 PythonIsolatedRunner。
 *
 * Runner 的语言层会先拦截 os/subprocess/socket，这里用专用脚本在调用
 * FastGPTInitPythonSandbox 后直接尝试危险能力，确保 seccomp/chroot/setuid
 * 本身也能形成边界。
 */
describe.skipIf(!shouldRunNativeIsolation)('Python native seccomp/chroot isolation', () => {
  it('降权到 sandbox uid/gid，并阻断 os.system 的 execve 落地', () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), 'fastgpt-native-sandbox-'));
    const probeScript = join(tmpdir(), `fastgpt-native-probe-${Date.now()}.py`);

    writeFileSync(
      probeScript,
      `
import ctypes
import json
import os
import sys

lib = ctypes.CDLL(${JSON.stringify(nativeLibraryPath)})
lib.FastGPTInitPythonSandbox.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
lib.FastGPTInitPythonSandbox.restype = ctypes.c_int
ret = lib.FastGPTInitPythonSandbox(${PYTHON_SANDBOX_UID}, ${PYTHON_SANDBOX_GID}, 0, 1)
if ret != 0:
    print(json.dumps({"init": ret}))
    sys.exit(1)

print(json.dumps({"uid": os.getuid(), "gid": os.getgid()}), flush=True)
rc = os.system("id")
print(json.dumps({"system_rc": rc}), flush=True)
`,
      'utf8'
    );

    const result = spawnSync('python3', ['-u', probeScript], {
      cwd: sandboxRoot,
      encoding: 'utf8',
      timeout: 5000
    });
    rmSync(probeScript, { force: true });
    rmSync(sandboxRoot, { recursive: true, force: true });

    expect(result.stdout).toContain(`"uid": ${PYTHON_SANDBOX_UID}`);
    expect(result.stdout).toContain(`"gid": ${PYTHON_SANDBOX_GID}`);
    expect(result.stdout).not.toContain('"system_rc": 0');
    expect(result.stdout + result.stderr).not.toMatch(/uid=\d+/);
  });

  it('显式禁用 seccomp 后仍保留 chroot 和降权', () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), 'fastgpt-python-native-no-seccomp-'));
    const probeScript = join(tmpdir(), `fastgpt-native-no-seccomp-${Date.now()}.py`);

    writeFileSync(
      probeScript,
      `
import ctypes
import json
import os
import socket
import sys

lib = ctypes.CDLL(${JSON.stringify(nativeLibraryPath)})
lib.FastGPTInitPythonSandbox.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
lib.FastGPTInitPythonSandbox.restype = ctypes.c_int
ret = lib.FastGPTInitPythonSandbox(${PYTHON_SANDBOX_UID}, ${PYTHON_SANDBOX_GID}, 0, 0)
if ret != 0:
    print(json.dumps({"init": ret}))
    sys.exit(1)

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.bind(("127.0.0.1", 0))
try:
    with open('/escape.txt', 'w') as file:
        file.write('blocked')
    write_error = None
except OSError as exc:
    write_error = exc.errno

print(json.dumps({
    "uid": os.getuid(),
    "gid": os.getgid(),
    "passwd_visible": os.path.exists('/etc/passwd'),
    "socket_bound": True,
    "write_error": write_error
}), flush=True)
`,
      'utf8'
    );

    const result = spawnSync('python3', ['-u', probeScript], {
      cwd: sandboxRoot,
      encoding: 'utf8',
      timeout: 5000
    });
    rmSync(probeScript, { force: true });
    rmSync(sandboxRoot, { recursive: true, force: true });

    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout.trim());
    expect(payload).toMatchObject({
      uid: PYTHON_SANDBOX_UID,
      gid: PYTHON_SANDBOX_GID,
      passwd_visible: false,
      socket_bound: true
    });
    expect(payload.write_error).toBeTypeOf('number');
  });

  it('生产 chroot 目录权限阻止 sandbox 用户枚举 /tmp，同时保留自身任务目录读写', () => {
    const existedBefore = existsSync(PYTHON_SANDBOX_ROOT);
    const hostTmpRoot = join(PYTHON_SANDBOX_ROOT, 'tmp');
    if (existedBefore && existsSync(hostTmpRoot)) {
      // 若运行在生产镜像中，先从可信侧验证镜像构建期预设的根与 /tmp 权限，防止被 runner 覆盖掩盖回退。
      const imageRootStat = statSync(PYTHON_SANDBOX_ROOT);
      const imageTmpStat = statSync(hostTmpRoot);
      expect(imageRootStat.uid).toBe(0);
      expect(imageRootStat.mode & 0o777).toBe(0o755);
      expect(imageTmpStat.uid).toBe(0);
      expect(imageTmpStat.mode & 0o777).toBe(0o711);
    }

    const runner = new PythonIsolatedRunner(1);
    const taskTmp: { hostPath: string; sandboxPath: string } = (runner as any).createTaskTmpDir();
    const probeScript = join(tmpdir(), `fastgpt-native-tmp0711-${Date.now()}.py`);

    try {
      if (!existedBefore) {
        // 非镜像环境由 createTaskTmpDir 首次创建根时对齐生产 0755，不改写已有生产根目录权限。
        chmodSync(PYTHON_SANDBOX_ROOT, 0o755);
      }

      const rootStat = statSync(PYTHON_SANDBOX_ROOT);
      const tmpStat = statSync(hostTmpRoot);
      const taskStat = statSync(taskTmp.hostPath);
      expect(rootStat.uid).toBe(0);
      expect(rootStat.mode & 0o777).toBe(0o755);
      expect(tmpStat.uid).toBe(0);
      expect(tmpStat.mode & 0o777).toBe(0o711);
      expect(taskTmp.sandboxPath).toMatch(/^\/tmp\/task-[0-9a-f]{32}$/);
      expect(taskStat.uid).toBe(PYTHON_SANDBOX_UID);
      expect(taskStat.gid).toBe(PYTHON_SANDBOX_GID);
      expect(taskStat.mode & 0o777).toBe(0o700);

      writeFileSync(
        probeScript,
        `
import ctypes
import errno
import json
import os
import sys

lib = ctypes.CDLL(${JSON.stringify(nativeLibraryPath)})
lib.FastGPTInitPythonSandbox.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
lib.FastGPTInitPythonSandbox.restype = ctypes.c_int
ret = lib.FastGPTInitPythonSandbox(${PYTHON_SANDBOX_UID}, ${PYTHON_SANDBOX_GID}, 0, 1)
if ret != 0:
    print(json.dumps({"init": ret}))
    sys.exit(1)

try:
    os.listdir('/tmp')
    list_errno = None
except OSError as exc:
    list_errno = exc.errno

own_file = ${JSON.stringify(`${taskTmp.sandboxPath}/ok.txt`)}
with open(own_file, 'w', encoding='utf-8') as f:
    f.write('task-ok')
with open(own_file, 'r', encoding='utf-8') as f:
    own_data = f.read()

print(json.dumps({
    "uid": os.getuid(),
    "list_blocked": list_errno == errno.EACCES,
    "own_data": own_data
}), flush=True)
`,
        'utf8'
      );

      const result = spawnSync('python3', ['-u', probeScript], {
        cwd: PYTHON_SANDBOX_ROOT,
        encoding: 'utf8',
        timeout: 5000
      });

      expect(result.status, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim());
      expect(payload).toEqual({
        uid: PYTHON_SANDBOX_UID,
        list_blocked: true,
        own_data: 'task-ok'
      });
    } finally {
      rmSync(probeScript, { force: true });
      rmSync(taskTmp.hostPath, { recursive: true, force: true });
      if (!existedBefore) {
        rmSync(PYTHON_SANDBOX_ROOT, { recursive: true, force: true });
      }
    }
  });
});
