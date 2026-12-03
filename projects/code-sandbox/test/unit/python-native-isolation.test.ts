import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'fs';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  PYTHON_SANDBOX_GID,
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

  it('chroot /tmp 设为 0711 时阻止 sandbox 用户枚举兄弟任务目录，同时保留自身任务目录读写', () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), 'fastgpt-python-native-tmp0711-'));
    const probeScript = join(tmpdir(), `fastgpt-native-tmp0711-${Date.now()}.py`);
    const chrootTmp = join(sandboxRoot, 'tmp');
    const ownTaskName = `task-${randomBytes(16).toString('hex')}`;
    const siblingTaskName = `task-${randomBytes(16).toString('hex')}`;
    const ownTaskHostDir = join(chrootTmp, ownTaskName);
    const siblingTaskHostDir = join(chrootTmp, siblingTaskName);

    mkdirSync(ownTaskHostDir, { recursive: true, mode: 0o700 });
    mkdirSync(siblingTaskHostDir, { recursive: true, mode: 0o700 });
    chownSync(chrootTmp, 0, 0);
    chmodSync(chrootTmp, 0o711);
    chownSync(ownTaskHostDir, PYTHON_SANDBOX_UID, PYTHON_SANDBOX_GID);
    chmodSync(ownTaskHostDir, 0o700);
    chownSync(siblingTaskHostDir, PYTHON_SANDBOX_UID, PYTHON_SANDBOX_GID);
    chmodSync(siblingTaskHostDir, 0o700);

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

own_file = '/tmp/${ownTaskName}/ok.txt'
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
      cwd: sandboxRoot,
      encoding: 'utf8',
      timeout: 5000
    });
    rmSync(probeScript, { force: true });
    rmSync(sandboxRoot, { recursive: true, force: true });

    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(result.stdout.trim());
    expect(payload).toEqual({
      uid: PYTHON_SANDBOX_UID,
      list_blocked: true,
      own_data: 'task-ok'
    });
  });
});
