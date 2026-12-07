import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const bootstrapPath = join(process.cwd(), 'src/isolated/python-bootstrap.py');

function runNativeIsolationProbe(options: { enableSeccomp: boolean; returnCode: number }) {
  const script = `
import importlib.util
import json

spec = importlib.util.spec_from_file_location('fastgpt_bootstrap', ${JSON.stringify(bootstrapPath)})
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)

calls = []

class FakeLib:
    def __init__(self):
        self.err = bootstrap._ctypes.create_string_buffer(b'load seccomp filter: operation canceled')

        def FastGPTInitPythonSandbox(uid, gid, enable_network, enable_seccomp):
            calls.append(['init', uid, gid, enable_network, enable_seccomp])
            return ${options.returnCode}

        def FastGPTLastError():
            calls.append(['last_error'])
            return bootstrap._ctypes.cast(self.err, bootstrap._ctypes.c_void_p)

        def FastGPTFreeCString(ptr):
            calls.append(['free'])

        self.FastGPTInitPythonSandbox = FastGPTInitPythonSandbox
        self.FastGPTLastError = FastGPTLastError
        self.FastGPTFreeCString = FastGPTFreeCString


bootstrap._ctypes.CDLL = lambda path: FakeLib()
error = None
try:
    bootstrap._init_native_isolation({
        'enabled': True,
        'enableSeccomp': ${options.enableSeccomp ? 'True' : 'False'},
        'libraryPath': '/fake.so',
        'uid': 65537,
        'gid': 65537,
        'enableNetwork': False
    })
except Exception as exc:
    error = str(exc)

print(json.dumps({
    'ready': bootstrap._native_isolation_ready,
    'calls': calls,
    'error': error
}, ensure_ascii=False))
`;

  const result = spawnSync('python3', ['-u', '-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  });

  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim());
}

describe('python bootstrap native isolation configuration', () => {
  it('显式禁用 seccomp 时仍调用 native 隔离初始化', () => {
    const payload = runNativeIsolationProbe({ enableSeccomp: false, returnCode: 0 });

    expect(payload.ready).toBe(true);
    expect(payload.error).toBeNull();
    expect(payload.calls).toEqual([['init', 65537, 65537, 0, 0]]);
  });

  it('seccomp 初始化失败时保持 fail-closed，不自动降级', () => {
    const payload = runNativeIsolationProbe({ enableSeccomp: true, returnCode: 1 });

    expect(payload.ready).toBe(false);
    expect(payload.error).toContain('load seccomp filter: operation canceled');
    expect(payload.calls).toEqual([['init', 65537, 65537, 0, 1], ['last_error'], ['free']]);
  });

  it('注入用户态辅助函数的 __globals__ 不暴露 bootstrap 敏感符号，且篡改模块全局或共享 builtins 不能削弱审计钩子', () => {
    const taskDir = mkdtempSync(join(tmpdir(), 'fastgpt-bootstrap-audit-task-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'fastgpt-bootstrap-audit-out-'));
    const insideFile = join(taskDir, 'inside.txt');
    const outsideFile = join(outsideDir, 'outside.txt');
    writeFileSync(insideFile, 'inside-ok', 'utf8');
    writeFileSync(outsideFile, 'outside-secret', 'utf8');

    const script = `
import builtins
import importlib.util
import json
import os
import subprocess

spec = importlib.util.spec_from_file_location('fastgpt_bootstrap', ${JSON.stringify(bootstrapPath)})
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)

inside_file = ${JSON.stringify(insideFile)}
outside_file = ${JSON.stringify(outsideFile)}

bootstrap._init_task_tmpdir(${JSON.stringify(taskDir)})
bootstrap._allowed_read_dirs, bootstrap._allowed_read_files = bootstrap._collect_allowed_read_targets()
helpers = bootstrap._create_user_helpers()

leaked = {}
for name in ('count_token', 'str_to_base64', 'create_hmac', 'delay', 'print', 'http_request'):
    g = helpers[name].__globals__
    leaked[name] = [k for k in ('_original_import', '_ctypes', '_os', '_builtins', 'sys') if k in g]

proxy = bootstrap._create_builtins_proxy(builtins)
orig_any = builtins.any
orig_bool = builtins.bool
proxy_writes_blocked = {}
for label, action in (
    ('set_any', lambda: setattr(proxy, 'any', lambda *a: False)),
    ('set_bool', lambda: setattr(proxy, 'bool', lambda *a: False)),
    ('set_custom', lambda: setattr(proxy, '_sandbox_probe', 1)),
    ('del_any', lambda: delattr(proxy, 'any')),
):
    try:
        action()
        proxy_writes_blocked[label] = False
    except AttributeError:
        proxy_writes_blocked[label] = True

shared_builtins_intact = (
    builtins.any is orig_any
    and builtins.bool is orig_bool
    and not hasattr(builtins, '_sandbox_probe')
)

bootstrap._install_audit_hook()

# 即使模块级文件策略与白名单被覆盖，已安装的闭包审计钩子仍按原始边界生效。
bootstrap._is_path_under_task_tmp = lambda path: True
bootstrap._is_write_mode = lambda mode: False
bootstrap._is_write_flags = lambda flags: False
bootstrap._is_direct_user_fs_access = lambda: False
bootstrap._allowed_read_dirs = ('/',)
bootstrap._allowed_read_files = frozenset([os.path.realpath(outside_file)])

with open(inside_file, 'r', encoding='utf-8') as f:
    inside_read = f.read()
with open(inside_file, 'w', encoding='utf-8') as f:
    f.write('inside-updated')

outside_read_blocked = False
try:
    open(outside_file, 'r', encoding='utf-8').close()
except RuntimeError:
    outside_read_blocked = True

outside_write_blocked = False
try:
    open(outside_file, 'w', encoding='utf-8').close()
except RuntimeError:
    outside_write_blocked = True

# 纵深验证：即便共享 builtins.any / builtins.bool 被外部篡改，闭包审计钩子依然阻断越界写操作。
audit_survives_builtins_tamper = False
try:
    builtins.any = lambda *a: False
    builtins.bool = lambda *a: False
    blocked_open = False
    blocked_os_open = False
    try:
        open(outside_file, 'w', encoding='utf-8').close()
    except RuntimeError:
        blocked_open = True
    try:
        fd = os.open(outside_file, os.O_WRONLY | os.O_CREAT)
        os.close(fd)
    except RuntimeError:
        blocked_os_open = True
    audit_survives_builtins_tamper = blocked_open and blocked_os_open
finally:
    builtins.any = orig_any
    builtins.bool = orig_bool

popen_blocked = False
try:
    subprocess.Popen(['echo', 'hi'])
except RuntimeError:
    popen_blocked = True

print(json.dumps({
    'leaked': leaked,
    'proxy_writes_blocked': proxy_writes_blocked,
    'shared_builtins_intact': shared_builtins_intact,
    'inside_read': inside_read,
    'outside_read_blocked': outside_read_blocked,
    'outside_write_blocked': outside_write_blocked,
    'audit_survives_builtins_tamper': audit_survives_builtins_tamper,
    'popen_blocked': popen_blocked
}))
`;

    try {
      const result = spawnSync('python3', ['-u', '-c', script], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
      });

      expect(result.status, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim());
      expect(payload.leaked).toEqual({
        count_token: [],
        str_to_base64: [],
        create_hmac: [],
        delay: [],
        print: [],
        http_request: []
      });
      expect(payload.proxy_writes_blocked).toEqual({
        set_any: true,
        set_bool: true,
        set_custom: true,
        del_any: true
      });
      expect(payload.shared_builtins_intact).toBe(true);
      expect(payload.inside_read).toBe('inside-ok');
      expect(payload.outside_read_blocked).toBe(true);
      expect(payload.outside_write_blocked).toBe(true);
      expect(payload.audit_survives_builtins_tamper).toBe(true);
      expect(payload.popen_blocked).toBe(true);
    } finally {
      rmSync(taskDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('运行时只读白名单排除宽泛根目录，区分目录/精确单文件，并允许受信任帧的包根目录元数据探测而不放开内容读取', () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'fastgpt-bootstrap-read-policy-'));
    const taskDir = join(fixtureRoot, 'task');
    const pkgParentDir = join(fixtureRoot, 'python3.13');
    const allowedDir = join(pkgParentDir, 'dist-packages');
    const siblingDir = join(pkgParentDir, 'dist-packages-sibling');
    const outsideDir = join(fixtureRoot, 'outside');
    mkdirSync(taskDir, { recursive: true });
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const allowedAsset = join(allowedDir, 'asset.txt');
    const siblingSecret = join(siblingDir, 'secret.txt');
    const parentSecret = join(pkgParentDir, 'parent-secret.txt');
    const missingMarker = join(pkgParentDir, '.matplotlib-repo');
    const ancestorSiblingSecret = join(fixtureRoot, 'ancestor-secret.txt');
    const exactConfigFile = join(fixtureRoot, 'runtime.conf');
    const prefixSiblingFile = join(fixtureRoot, 'runtime.conf.extra');
    const outsideSecret = join(outsideDir, 'secret.txt');

    writeFileSync(allowedAsset, 'asset-ok', 'utf8');
    writeFileSync(siblingSecret, 'sibling-secret', 'utf8');
    writeFileSync(parentSecret, 'parent-secret', 'utf8');
    writeFileSync(ancestorSiblingSecret, 'ancestor-secret', 'utf8');
    writeFileSync(exactConfigFile, 'config-ok', 'utf8');
    writeFileSync(prefixSiblingFile, 'extra-secret', 'utf8');
    writeFileSync(outsideSecret, 'outside-secret', 'utf8');

    const script = `
import importlib.util
import json
import os

spec = importlib.util.spec_from_file_location('fastgpt_bootstrap', ${JSON.stringify(bootstrapPath)})
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)

collected_dirs, collected_files = bootstrap._collect_allowed_read_targets()
collected_meta_dirs, collected_ancestors = bootstrap._collect_allowed_metadata_targets(collected_dirs)
broad_roots = ('/', '/usr', '/usr/local', '/lib', '/etc', '/tmp')
broad_roots_present = [root for root in broad_roots if root in collected_dirs or os.path.realpath(root) in collected_dirs]
broad_meta_present = [root for root in ('/', '/usr', '/usr/local', '/usr/lib', '/usr/local/lib', '/lib', '/etc', '/tmp') if root in collected_meta_dirs or os.path.realpath(root) in collected_meta_dirs]

allowed_dir = os.path.realpath(${JSON.stringify(allowedDir)})
pkg_parent_dir = os.path.realpath(${JSON.stringify(pkgParentDir)})
fixture_root = os.path.realpath(${JSON.stringify(fixtureRoot)})
exact_file = os.path.realpath(${JSON.stringify(exactConfigFile)})

bootstrap._init_task_tmpdir(${JSON.stringify(taskDir)})
bootstrap._allowed_read_dirs = (allowed_dir,)
bootstrap._allowed_read_files = frozenset({exact_file})
bootstrap._allowed_metadata_dirs = (pkg_parent_dir,)
bootstrap._allowed_metadata_ancestors = frozenset({fixture_root})
bootstrap._install_os_guards()
bootstrap._install_audit_hook()

# 通过受信任运行时帧验证内容读取与元数据探测边界（覆盖 Python 3.13 Path.exists 对 .matplotlib-repo 的 stat 行为）。
trusted_ns = {'os': os}
exec(
    compile(
        """
def try_read(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return {'ok': True, 'data': f.read()}
    except (PermissionError, RuntimeError):
        return {'ok': False, 'data': None}

def try_listdir(path):
    try:
        os.listdir(path)
        return True
    except (PermissionError, RuntimeError):
        return False

def try_stat(path):
    try:
        os.stat(path)
        return 'ok'
    except FileNotFoundError:
        return 'enoent'
    except (PermissionError, RuntimeError):
        return 'blocked'

def try_lstat(path):
    try:
        os.lstat(path)
        return 'ok'
    except (PermissionError, RuntimeError):
        return 'blocked'
""",
        '<frozen _test_trusted_reader>',
        'exec',
    ),
    trusted_ns,
)
try_read = trusted_ns['try_read']
try_listdir = trusted_ns['try_listdir']
try_stat = trusted_ns['try_stat']
try_lstat = trusted_ns['try_lstat']

# 用户帧直接调用 os.stat 访问包父目录仍必须阻断。
user_ns = {'os': os}
exec(
    compile(
        """
def user_stat(path):
    try:
        os.stat(path)
        return 'ok'
    except FileNotFoundError:
        return 'enoent'
    except (PermissionError, RuntimeError):
        return 'blocked'
""",
        '<sandbox-user>',
        'exec',
    ),
    user_ns,
)

print(json.dumps({
    'broad_roots_present': broad_roots_present,
    'broad_meta_present': broad_meta_present,
    'has_exact_files': len(collected_files) > 0,
    'has_ancestors': len(collected_ancestors) > 0,
    'allowed_asset': try_read(${JSON.stringify(allowedAsset)}),
    'exact_config': try_read(${JSON.stringify(exactConfigFile)}),
    'sibling_dir_file': try_read(${JSON.stringify(siblingSecret)}),
    'prefix_sibling_file': try_read(${JSON.stringify(prefixSiblingFile)}),
    'outside_file': try_read(${JSON.stringify(outsideSecret)}),
    'parent_secret_read': try_read(${JSON.stringify(parentSecret)}),
    'parent_listdir': try_listdir(${JSON.stringify(pkgParentDir)}),
    'missing_marker_stat': try_stat(${JSON.stringify(missingMarker)}),
    'ancestor_exact_lstat': try_lstat(${JSON.stringify(fixtureRoot)}),
    'ancestor_sibling_stat': try_stat(${JSON.stringify(ancestorSiblingSecret)}),
    'outside_stat': try_stat(${JSON.stringify(outsideSecret)}),
    'user_marker_stat': user_ns['user_stat'](${JSON.stringify(missingMarker)}),
}))
`;

    try {
      const result = spawnSync('python3', ['-u', '-c', script], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
      });

      expect(result.status, result.stderr).toBe(0);
      const payload = JSON.parse(result.stdout.trim());
      expect(payload.broad_roots_present).toEqual([]);
      expect(payload.broad_meta_present).toEqual([]);
      expect(payload.has_exact_files).toBe(true);
      expect(payload.has_ancestors).toBe(true);
      expect(payload.allowed_asset).toEqual({ ok: true, data: 'asset-ok' });
      expect(payload.exact_config).toEqual({ ok: true, data: 'config-ok' });
      expect(payload.sibling_dir_file).toEqual({ ok: false, data: null });
      expect(payload.prefix_sibling_file).toEqual({ ok: false, data: null });
      expect(payload.outside_file).toEqual({ ok: false, data: null });
      expect(payload.parent_secret_read).toEqual({ ok: false, data: null });
      expect(payload.parent_listdir).toBe(false);
      expect(payload.missing_marker_stat).toBe('enoent');
      expect(payload.ancestor_exact_lstat).toBe('ok');
      expect(payload.ancestor_sibling_stat).toBe('blocked');
      expect(payload.outside_stat).toBe('blocked');
      expect(payload.user_marker_stat).toBe('blocked');
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
