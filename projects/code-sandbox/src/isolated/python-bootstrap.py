#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Single-shot Python bootstrap for FastGPT isolated runner."""

import ast as _ast
import base64 as _base64
import builtins as _builtins
import ctypes as _ctypes
import copy as _copy
import hashlib as _hashlib
import hmac as _hmac
import inspect as _inspect_mod
import ipaddress as _ipaddress
import json
import math as _math
import os as _os
import signal
import sys
import sysconfig as _sysconfig
import time as _time
import traceback as _tb
import types as _types
import urllib.parse as _urllib_parse
import encodings.idna as _encodings_idna  # noqa: F401

_STDLIB_MODULES = sys.stdlib_module_names if hasattr(sys, 'stdlib_module_names') else frozenset()
_DANGEROUS_STDLIB = frozenset({
    'os', 'posix', 'nt', 'subprocess', '_posixsubprocess', 'shutil', 'pathlib', 'glob', 'tempfile',
    'multiprocessing', 'threading', '_thread', 'concurrent',
    'ctypes', '_ctypes', 'importlib', '_imp', 'runpy', 'code', 'codeop', 'compileall',
    'inspect', 'timeit', 'doctest', 'pdb', 'bdb', 'profile', 'cProfile', 'trace',
    'faulthandler', 'traceback', 'linecache', 'dis', 'ast', 'tokenize', 'symtable',
    'pkgutil', 'zipimport', 'sysconfig', 'fileinput',
    'socket', '_socket', 'http', 'urllib', 'ftplib', 'smtplib', 'poplib', 'imaplib',
    'xmlrpc', 'socketserver', 'ssl', '_ssl', 'asyncio', 'selectors', 'select',
    'signal', '_signal', 'resource', 'pty', 'termios', 'tty', 'fcntl',
    'mmap', 'dbm', 'sqlite3', 'shelve',
    'webbrowser', 'turtle', 'tkinter', 'idlelib',
    'venv', 'ensurepip', 'pip', 'site',
    'gc', 'sys', 'builtins', 'marshal', 'pickle', '_pickle', '_io', '_operator',
})

_REQUEST_LIMITS = {
    'max_requests': 30,
    'timeout': 60,
    'max_response_size': 10 * 1024 * 1024,
    'max_request_body_size': 5 * 1024 * 1024,
    'max_output_size': 10 * 1024 * 1024,
    'allowed_protocols': ['http:', 'https:']
}

_request_count = 0
_allowed_modules = set()
_original_import = _builtins.__import__
_original_json_dumps = json.dumps
_builtins_proxy = None
_operator_proxy = None
_original_open = open
_original_os_functions = {}
_path_guard = False
_logs = []
_logs_truncated = False
_MAX_LOG_SIZE = 1024 * 1024
_timeout_stage = 0
_audit_hook_installed = False
_native_isolation_ready = False
_task_tmpdir = None
_matplotlib_tmpdir = None
_stdlib_prefixes = ()
_allowed_read_dirs = ()
_allowed_read_files = frozenset()
_allowed_metadata_dirs = ()
_allowed_metadata_ancestors = frozenset()

_FORBIDDEN_ATTRS = frozenset({
    '__class__', '__base__', '__bases__', '__mro__', '__subclasses__',
    '__globals__', '__code__', '__closure__', '__func__', '__self__',
    '__dict__', '__getattribute__', '__getattr__', '__setattr__', '__delattr__',
    '__builtins__', '__loader__', '__spec__', '__traceback__',
    'f_back', 'f_globals', 'f_locals', 'f_builtins', 'f_code',
    'tb_frame', 'tb_next',
    'gi_frame', 'gi_code', 'cr_frame', 'cr_code', 'ag_frame', 'ag_code',
})

# 纯 Python 标准库文件打开封装：审计调用栈时穿透这些帧，避免用户代码借壳绕过路径检查。
_THIN_FS_WRAPPER_SUFFIXES = (
    '/codecs.py',
    '/io.py',
    '/_pyio.py',
    '/gzip.py',
    '/bz2.py',
    '/lzma.py',
    '/tarfile.py',
    '/zipfile.py',
    '/zipfile/__init__.py',
    '/linecache.py',
    '/tokenize.py',
    '/fileinput.py',
    '/configparser.py',
    '/pathlib.py',
    '/pathlib/_local.py',
    '/pathlib/_abc.py',
)

_FORBIDDEN_BUILTINS = frozenset({
    'eval', 'exec', 'compile', 'input', 'breakpoint',
    'globals', 'locals', 'vars', 'dir', 'super',
})


def _write_result(payload):
    sys.stdout.write(_original_json_dumps({'type': 'result', **payload}, ensure_ascii=False, default=str) + '\n')
    sys.stdout.flush()


def _format_execution_error(error):
    """返回异常链、traceback 和失败前输出；限制诊断长度，避免覆盖原始错误。"""
    diagnostic_limit = 16 * 1024
    try:
        detail = ''.join(_tb.format_exception(type(error), error, error.__traceback__)).rstrip()
    except Exception:
        # 异常对象的格式化也可能报错，此时仍返回合法的失败响应。
        detail = type(error).__name__ + ': unable to format exception'
    if len(detail) > diagnostic_limit:
        # 保留异常类型及原因开头，超长异常消息也不能把它们从诊断中挤掉。
        detail = detail[:diagnostic_limit] + '\n[error truncated]'
    logs = '\n'.join(_logs)
    if logs or _logs_truncated:
        detail += '\nConsole output:\n'
        if len(logs) > diagnostic_limit:
            detail += '[earlier logs truncated]\n'
        detail += logs[-diagnostic_limit:]
        if _logs_truncated:
            detail += '\n[log capture limit reached]'
    return detail


def _init_request_limits(limits):
    if not limits:
        return
    if 'maxRequests' in limits:
        _REQUEST_LIMITS['max_requests'] = limits['maxRequests']
    if 'timeoutMs' in limits:
        _REQUEST_LIMITS['timeout'] = max(1, limits['timeoutMs'] // 1000)
    if 'maxResponseSize' in limits:
        _REQUEST_LIMITS['max_response_size'] = limits['maxResponseSize']
    if 'maxRequestBodySize' in limits:
        _REQUEST_LIMITS['max_request_body_size'] = limits['maxRequestBodySize']
    if 'maxOutputSize' in limits:
        _REQUEST_LIMITS['max_output_size'] = limits['maxOutputSize']


def count_token(text):
    if not isinstance(text, str):
        text = str(text)
    return _math.ceil(len(text) / 4)


def str_to_base64(text, prefix=''):
    b64 = _base64.b64encode(text.encode('utf-8')).decode('utf-8')
    return prefix + b64


def create_hmac(algorithm, secret):
    timestamp = str(int(_time.time() * 1000))
    string_to_sign = timestamp + '\n' + secret
    h = _hmac.new(secret.encode('utf-8'), string_to_sign.encode('utf-8'), algorithm)
    sign = _urllib_parse.quote(_base64.b64encode(h.digest()).decode('utf-8'))
    return {"timestamp": timestamp, "sign": sign}


def delay(ms):
    if ms > 10000:
        raise ValueError("Delay must be <= 10000ms")
    _time.sleep(ms / 1000)
    return None


def _init_native_isolation(isolation):
    global _native_isolation_ready
    if _native_isolation_ready:
        return
    if not isolation or not isolation.get('enabled'):
        return

    lib_path = isolation.get('libraryPath') or './fastgpt_python_sandbox.so'
    try:
        lib = _ctypes.CDLL(lib_path)
    except Exception as e:
        raise RuntimeError(f"Failed to load native python sandbox library: {e}")

    lib.FastGPTInitPythonSandbox.argtypes = [
        _ctypes.c_int, _ctypes.c_int, _ctypes.c_int, _ctypes.c_int
    ]
    lib.FastGPTInitPythonSandbox.restype = _ctypes.c_int
    lib.FastGPTLastError.argtypes = []
    lib.FastGPTLastError.restype = _ctypes.c_void_p
    lib.FastGPTFreeCString.argtypes = [_ctypes.c_void_p]
    lib.FastGPTFreeCString.restype = None

    ret = lib.FastGPTInitPythonSandbox(
        int(isolation.get('uid') or 65537),
        int(isolation.get('gid') or 65537),
        1 if isolation.get('enableNetwork') else 0,
        1 if isolation.get('enableSeccomp') else 0
    )
    if ret == 0:
        _native_isolation_ready = True
        return

    err_ptr = lib.FastGPTLastError()
    try:
        err_text = _ctypes.cast(err_ptr, _ctypes.c_char_p).value.decode('utf-8') if err_ptr else ''
    finally:
        if err_ptr:
            lib.FastGPTFreeCString(err_ptr)

    raise RuntimeError(err_text or f"Native python sandbox init failed: {ret}")


_THIN_FS_WRAPPER_FROZEN = frozenset({
    '<frozen codecs>',
    '<frozen io>',
    '<frozen _pyio>',
    '<frozen pathlib>',
})


def _get_stdlib_prefixes():
    prefixes = []
    try:
        paths = _sysconfig.get_paths()
        for key in ('stdlib', 'platstdlib'):
            value = paths.get(key) or ''
            if value:
                prefixes.append(value)
                resolved = _os.path.realpath(value)
                if resolved and resolved != value:
                    prefixes.append(resolved)
    except Exception:
        pass
    return tuple(dict.fromkeys(prefixes))


def _is_stdlib_frame(filename: str, stdlib_prefixes=None):
    if not filename:
        return False
    prefixes = stdlib_prefixes if stdlib_prefixes is not None else (_stdlib_prefixes or _get_stdlib_prefixes())
    return any(prefix and filename.startswith(prefix) for prefix in prefixes)


def _is_site_packages_frame(filename: str):
    return 'site-packages' in filename or 'dist-packages' in filename


def _is_trusted_runtime_frame(filename: str, bootstrap_file=__file__, stdlib_prefixes=None):
    if not filename:
        return False
    if filename == bootstrap_file or filename.startswith('<frozen '):
        return True
    return _is_stdlib_frame(filename, stdlib_prefixes) or _is_site_packages_frame(filename)


def _is_thin_fs_wrapper_frame(filename: str):
    if not filename:
        return False
    if filename in _THIN_FS_WRAPPER_FROZEN:
        return True
    normalized = filename.replace('\\', '/')
    return any(normalized.endswith(suffix) for suffix in _THIN_FS_WRAPPER_SUFFIXES)


_BROAD_READ_ROOTS = frozenset({
    '', '/', '/usr', '/usr/local', '/lib', '/etc', '/var', '/opt',
    '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp',
})

_ALLOWED_RUNTIME_READ_DIRS = (
    '/usr/lib/x86_64-linux-gnu',
    '/usr/lib/aarch64-linux-gnu',
    '/lib/x86_64-linux-gnu',
    '/lib/aarch64-linux-gnu',
    '/lib64',
    '/usr/share/zoneinfo',
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    '/usr/share/ca-certificates',
    '/etc/ssl',
    '/etc/ca-certificates',
    '/etc/fonts',
    '/private/etc/ssl',
    '/private/var/db/timezone',
    '/System/Library/Fonts',
    '/System/Library/AssetsV2',
    '/Library/Fonts',
    '/Library/Frameworks/Python.framework',
)

_ALLOWED_RUNTIME_READ_FILES = (
    '/etc/localtime',
    '/etc/nsswitch.conf',
    '/etc/hosts',
    '/etc/resolv.conf',
    '/etc/mime.types',
    '/dev/null',
    '/dev/zero',
    '/dev/random',
    '/dev/urandom',
    '/System/Library/CoreServices/SystemVersion.plist',
)


def _collect_allowed_read_targets():
    """收集 stdlib/三方库只读运行时资产目录与精确单文件，排除 /usr、/usr/local 等宽泛根目录。"""
    dir_candidates = [
        _os.path.dirname(_os.path.realpath(__file__)),
        *_ALLOWED_RUNTIME_READ_DIRS,
    ]
    file_candidates = list(_ALLOWED_RUNTIME_READ_FILES)
    if sys.executable:
        file_candidates.append(sys.executable)
    try:
        paths = _sysconfig.get_paths()
        for key in ('stdlib', 'platstdlib', 'purelib', 'platlib'):
            value = paths.get(key)
            if value:
                dir_candidates.append(value)
    except Exception:
        pass
    for entry in sys.path:
        if not entry or not isinstance(entry, str):
            continue
        try:
            real_entry = _os.path.realpath(entry)
        except Exception:
            continue
        if real_entry in _BROAD_READ_ROOTS:
            continue
        if _os.path.isfile(real_entry):
            file_candidates.append(real_entry)
        else:
            dir_candidates.append(real_entry)

    resolved_dirs = []
    for item in dir_candidates:
        if not item or not isinstance(item, str):
            continue
        try:
            real = _os.path.realpath(item)
        except Exception:
            continue
        if real in _BROAD_READ_ROOTS:
            continue
        resolved_dirs.append(real)

    resolved_files = []
    for item in file_candidates:
        if not item or not isinstance(item, str):
            continue
        try:
            real = _os.path.realpath(item)
        except Exception:
            continue
        if real in _BROAD_READ_ROOTS:
            continue
        resolved_files.append(real)

    return tuple(dict.fromkeys(resolved_dirs)), frozenset(resolved_files)


def _collect_allowed_metadata_targets(allowed_read_dirs=None):
    """收集包安装根目录的只读元数据探测范围（仅限 stat/lstat/access，不放开 open/listdir）。"""
    dirs = _allowed_read_dirs if allowed_read_dirs is None else allowed_read_dirs
    broad_metadata_roots = _BROAD_READ_ROOTS | frozenset({'/usr/lib', '/usr/local/lib'})
    metadata_dir_candidates = []
    try:
        paths = _sysconfig.get_paths()
        for key in ('purelib', 'platlib'):
            value = paths.get(key)
            if value:
                metadata_dir_candidates.append(_os.path.dirname(_os.path.realpath(value)))
    except Exception:
        pass
    for entry in sys.path:
        if not entry or not isinstance(entry, str):
            continue
        try:
            real_entry = _os.path.realpath(entry)
        except Exception:
            continue
        if _os.path.basename(real_entry) in ('site-packages', 'dist-packages'):
            metadata_dir_candidates.append(_os.path.dirname(real_entry))

    resolved_metadata_dirs = []
    for item in metadata_dir_candidates:
        if not item or not isinstance(item, str):
            continue
        try:
            real = _os.path.realpath(item)
        except Exception:
            continue
        if real in broad_metadata_roots:
            continue
        resolved_metadata_dirs.append(real)

    # Path.resolve()/realpath 在解析已授权资产路径时会沿祖先目录执行 lstat，
    # 仅放行这些精确祖先目录节点本身的元数据探测，不递归放行其子路径。
    ancestors = set()
    for directory in dirs:
        current = directory
        while current:
            parent = _os.path.dirname(current)
            if not parent or parent == current:
                if parent:
                    ancestors.add(parent)
                break
            ancestors.add(parent)
            current = parent

    return tuple(dict.fromkeys(resolved_metadata_dirs)), frozenset(ancestors)


def _create_builtins_proxy(original):
    """通过闭包封装原始 builtins 并设为只读，避免篡改共享 builtins 状态影响审计钩子。"""
    forbidden_builtins = _FORBIDDEN_BUILTINS
    restricted_open = _restricted_open
    safe_getattr = _safe_getattr
    safe_setattr = _safe_setattr
    safe_delattr = _safe_delattr
    orig_getattr = getattr
    attr_error = AttributeError

    class _BuiltinsProxy(_types.ModuleType):
        def __init__(self):
            super().__init__('builtins')

        def __getattr__(self, name):
            if name == 'open':
                return restricted_open
            if name == 'getattr':
                return safe_getattr
            if name == 'setattr':
                return safe_setattr
            if name == 'delattr':
                return safe_delattr
            if name in forbidden_builtins:
                raise attr_error(f"builtins.{name} is not available in sandbox")
            return orig_getattr(original, name)

        def __setattr__(self, name, value):
            raise attr_error(f"builtins.{name} cannot be modified in sandbox")

        def __delattr__(self, name):
            raise attr_error(f"builtins.{name} cannot be deleted in sandbox")

    return _BuiltinsProxy()


def _create_operator_proxy(original):
    """拦截 C 层属性反射入口（attrgetter/methodcaller），同时保留 operator 其余正常能力。"""
    forbidden = _FORBIDDEN_ATTRS
    orig_attrgetter = original.attrgetter
    orig_methodcaller = original.methodcaller

    def _safe_attrgetter(*attrs):
        for attr in attrs:
            if not isinstance(attr, str):
                raise TypeError(f"attribute name must be a string, not '{type(attr).__name__}'")
            for segment in attr.split('.'):
                if segment in forbidden:
                    raise AttributeError(f"Access to {segment} is not allowed in sandbox")
        return orig_attrgetter(*attrs)

    def _safe_methodcaller(name, *args, **kwargs):
        if not isinstance(name, str):
            raise TypeError(f"method name must be a string, not '{type(name).__name__}'")
        if name in forbidden:
            raise AttributeError(f"Access to {name} is not allowed in sandbox")
        return orig_methodcaller(name, *args, **kwargs)

    class _OperatorProxy(_types.ModuleType):
        def __init__(self):
            super().__init__('operator')

        def __getattr__(self, name):
            if name == 'attrgetter':
                return _safe_attrgetter
            if name == 'methodcaller':
                return _safe_methodcaller
            if name in forbidden:
                raise AttributeError(f"Access to {name} is not allowed in sandbox")
            return getattr(original, name)

        def __setattr__(self, name, value):
            raise AttributeError("operator module cannot be modified in sandbox")

        def __delattr__(self, name):
            raise AttributeError("operator module cannot be modified in sandbox")

    return _OperatorProxy()


def _safe_getattr(obj, name, *args):
    if isinstance(name, str) and name in _FORBIDDEN_ATTRS:
        raise AttributeError(f"Access to {name} is not allowed in sandbox")
    return getattr(obj, name, *args)


def _safe_setattr(obj, name, value):
    raise AttributeError("Use of setattr is not allowed in sandbox")


def _safe_delattr(obj, name):
    raise AttributeError("Use of delattr is not allowed in sandbox")


def _is_direct_user_import_call():
    """默认拒绝非受信任运行时帧的危险 import，防止 timeit 等合成文件名绕过。"""
    try:
        frame = sys._getframe(1)
        while frame:
            filename = frame.f_code.co_filename or ''
            if filename == __file__:
                frame = frame.f_back
                continue
            if filename.startswith('<frozen importlib'):
                return False
            return not _is_trusted_runtime_frame(filename)
    except Exception:
        return True
    return True


def _safe_import(name, *args, **kwargs):
    top_level = name.split('.')[0]
    untrusted_caller = _is_direct_user_import_call()
    if top_level == 'builtins' and _builtins_proxy is not None:
        return _builtins_proxy
    if top_level == 'operator' and untrusted_caller and _operator_proxy is not None:
        return _operator_proxy
    if top_level in _STDLIB_MODULES and top_level not in _DANGEROUS_STDLIB:
        return _original_import(name, *args, **kwargs)
    if top_level in _allowed_modules:
        return _original_import(name, *args, **kwargs)
    if untrusted_caller:
        raise ImportError(f"Module '{name}' is not in the allowlist.")
    return _original_import(name, *args, **kwargs)


def _validate_user_code(code: str):
    try:
        tree = _ast.parse(code)
    except SyntaxError:
        return

    forbidden_builtin_calls = {
        'eval', 'exec', 'compile', 'globals', 'locals', 'vars', 'dir',
        'breakpoint', 'input', 'super'
    }

    for node in _ast.walk(tree):
        if isinstance(node, _ast.Attribute) and node.attr in _FORBIDDEN_ATTRS:
            raise RuntimeError(f"Access to {node.attr} is not allowed in sandbox")
        if isinstance(node, _ast.Call) and isinstance(node.func, _ast.Name):
            if node.func.id in forbidden_builtin_calls:
                raise RuntimeError(f"Use of {node.func.id} is not allowed in sandbox")
            if node.func.id in ('setattr', 'delattr'):
                raise RuntimeError(f"Use of {node.func.id} is not allowed in sandbox")
            if node.func.id == 'getattr':
                if len(node.args) < 2 or not isinstance(node.args[1], _ast.Constant):
                    raise RuntimeError("Dynamic getattr is not allowed in sandbox")
                if node.args[1].value in _FORBIDDEN_ATTRS:
                    raise RuntimeError(f"Access to {node.args[1].value} is not allowed in sandbox")


def _is_path_allowed_runtime_read(path, allowed_dirs=None, allowed_files=None):
    global _path_guard
    dirs = _allowed_read_dirs if allowed_dirs is None else allowed_dirs
    files = _allowed_read_files if allowed_files is None else allowed_files
    if not dirs and not files:
        return False
    try:
        path_text = _os.fspath(path)
    except Exception:
        return False
    if not isinstance(path_text, str):
        return False
    try:
        _path_guard = True
        candidate = _os.path.realpath(
            path_text if _os.path.isabs(path_text) else _os.path.join(_os.getcwd(), path_text)
        )
        if candidate in files:
            return True
        for directory in dirs:
            if candidate == directory or candidate.startswith(directory.rstrip(_os.sep) + _os.sep):
                return True
        return False
    except Exception:
        return False
    finally:
        _path_guard = False


def _restricted_open(*args, **kwargs):
    path = args[0] if args else None
    mode = kwargs.get('mode', args[1] if len(args) > 1 else 'r')
    is_user_access = _is_direct_user_fs_access()

    if not _is_path_under_task_tmp(path):
        if is_user_access:
            raise PermissionError("File system access is not allowed in sandbox")
        if _is_write_mode(mode):
            raise PermissionError("File writes are only allowed in the task temporary directory")
        if not isinstance(path, int) and not _is_path_allowed_runtime_read(path):
            raise PermissionError("File system access is not allowed in sandbox")
    return _original_open(*args, **kwargs)


def _is_user_code_filename(filename):
    return not _is_trusted_runtime_frame(filename)


def _is_write_mode(mode):
    mode_text = str(mode or 'r')
    return any(flag in mode_text for flag in ('w', 'a', 'x', '+'))


def _is_write_flags(flags):
    try:
        flags_int = int(flags)
    except Exception:
        return False
    return bool(
        flags_int
        & (
            _os.O_WRONLY
            | _os.O_RDWR
            | _os.O_CREAT
            | _os.O_APPEND
            | _os.O_TRUNC
        )
    )


def _is_path_under_task_tmp(path):
    global _path_guard
    if not _task_tmpdir:
        return False
    try:
        path_text = _os.fspath(path)
    except Exception:
        return False
    if not isinstance(path_text, str):
        return False
    try:
        _path_guard = True
        root = _os.path.realpath(_task_tmpdir)
        candidate = _os.path.realpath(path_text if _os.path.isabs(path_text) else _os.path.join(_os.getcwd(), path_text))
        return candidate == root or candidate.startswith(root.rstrip(_os.sep) + _os.sep)
    except Exception:
        return False
    finally:
        _path_guard = False


def _is_called_from_matplotlib():
    try:
        frame = sys._getframe(1)
        while frame:
            filename = frame.f_code.co_filename or ''
            normalized = filename.replace('\\', '/')
            if '/matplotlib/' in normalized:
                return True
            frame = frame.f_back
    except Exception:
        return False
    return False


def _first_external_caller_filename():
    try:
        frame = sys._getframe(1)
        while frame:
            filename = frame.f_code.co_filename or ''
            if filename == __file__ or _is_thin_fs_wrapper_frame(filename):
                frame = frame.f_back
                continue
            return filename
    except Exception:
        return ''
    return ''


def _is_direct_user_fs_access():
    return _is_user_code_filename(_first_external_caller_filename())


def _is_path_allowed_runtime_metadata(
    path,
    allowed_dirs=None,
    allowed_files=None,
    metadata_dirs=None,
    metadata_ancestors=None,
):
    global _path_guard
    dirs = _allowed_read_dirs if allowed_dirs is None else allowed_dirs
    files = _allowed_read_files if allowed_files is None else allowed_files
    meta_dirs = _allowed_metadata_dirs if metadata_dirs is None else metadata_dirs
    ancestors = _allowed_metadata_ancestors if metadata_ancestors is None else metadata_ancestors
    if not dirs and not files and not meta_dirs and not ancestors:
        return False
    try:
        path_text = _os.fspath(path)
    except Exception:
        return False
    if not isinstance(path_text, str):
        return False
    try:
        _path_guard = True
        candidate = _os.path.realpath(
            path_text if _os.path.isabs(path_text) else _os.path.join(_os.getcwd(), path_text)
        )
        if candidate in files or candidate in ancestors:
            return True
        for directory in dirs:
            if candidate == directory or candidate.startswith(directory.rstrip(_os.sep) + _os.sep):
                return True
        for directory in meta_dirs:
            if candidate == directory or candidate.startswith(directory.rstrip(_os.sep) + _os.sep):
                return True
        return False
    except Exception:
        return False
    finally:
        _path_guard = False


def _guard_fs_read_path(path):
    if _path_guard:
        return
    if _is_path_under_task_tmp(path):
        return
    if _is_direct_user_fs_access():
        raise PermissionError("File system access is only allowed in the task temporary directory")
    if not isinstance(path, int) and not _is_path_allowed_runtime_read(path):
        raise PermissionError("File system access is only allowed in the task temporary directory")


def _guard_fs_metadata_path(path):
    if _path_guard:
        return
    if _is_path_under_task_tmp(path):
        return
    if _is_direct_user_fs_access():
        raise PermissionError("File system access is only allowed in the task temporary directory")
    if not isinstance(path, int) and not _is_path_allowed_runtime_metadata(path):
        raise PermissionError("File system access is only allowed in the task temporary directory")


def _guard_fs_write_path(path):
    if _path_guard:
        return
    if not _is_path_under_task_tmp(path):
        raise PermissionError("File system writes are only allowed in the task temporary directory")


def _install_os_guards():
    if _original_os_functions:
        return

    def wrap_read_path(name):
        original = getattr(_os, name, None)
        if original is None:
            return
        _original_os_functions[name] = original

        def guarded(path, *args, **kwargs):
            _guard_fs_read_path(path)
            return original(path, *args, **kwargs)

        setattr(_os, name, guarded)

    def wrap_metadata_path(name):
        original = getattr(_os, name, None)
        if original is None:
            return
        _original_os_functions[name] = original

        def guarded(path, *args, **kwargs):
            _guard_fs_metadata_path(path)
            return original(path, *args, **kwargs)

        setattr(_os, name, guarded)

    def wrap_write_path(name):
        original = getattr(_os, name, None)
        if original is None:
            return
        _original_os_functions[name] = original

        def guarded(path, *args, **kwargs):
            _guard_fs_write_path(path)
            return original(path, *args, **kwargs)

        setattr(_os, name, guarded)

    def wrap_write_pair(name):
        original = getattr(_os, name, None)
        if original is None:
            return
        _original_os_functions[name] = original

        def guarded(src, dst, *args, **kwargs):
            _guard_fs_write_path(src)
            _guard_fs_write_path(dst)
            return original(src, dst, *args, **kwargs)

        setattr(_os, name, guarded)

    original_open = _os.open
    _original_os_functions['open'] = original_open

    def guarded_open(path, flags, *args, **kwargs):
        if _is_write_flags(flags):
            _guard_fs_write_path(path)
        else:
            _guard_fs_read_path(path)
        return original_open(path, flags, *args, **kwargs)

    _os.open = guarded_open

    for name in ('listdir', 'scandir', 'chdir'):
        wrap_read_path(name)
    for name in ('stat', 'lstat', 'access'):
        wrap_metadata_path(name)
    for name in ('mkdir', 'makedirs', 'remove', 'unlink', 'rmdir', 'truncate', 'chmod', 'chown', 'utime'):
        wrap_write_path(name)
    for name in ('rename', 'replace', 'symlink', 'link'):
        wrap_write_pair(name)


def _install_matplotlib_tmpdir_patch():
    if not _matplotlib_tmpdir:
        return
    try:
        import tempfile as _tempfile
    except Exception:
        return

    original_gettempdir = _tempfile.gettempdir
    original_gettempdirb = getattr(_tempfile, 'gettempdirb', None)
    original_candidate_tempdir_list = getattr(_tempfile, '_candidate_tempdir_list', None)

    def matplotlib_gettempdir():
        if _is_called_from_matplotlib():
            return _matplotlib_tmpdir
        return original_gettempdir()

    _tempfile.gettempdir = matplotlib_gettempdir

    if original_gettempdirb is not None:
        def matplotlib_gettempdirb():
            if _is_called_from_matplotlib():
                return _os.fsencode(_matplotlib_tmpdir)
            return original_gettempdirb()

        _tempfile.gettempdirb = matplotlib_gettempdirb

    if original_candidate_tempdir_list is not None:
        def matplotlib_candidate_tempdir_list():
            if _is_called_from_matplotlib():
                return [_matplotlib_tmpdir]
            return original_candidate_tempdir_list()

        _tempfile._candidate_tempdir_list = matplotlib_candidate_tempdir_list


def _init_task_tmpdir(path):
    global _task_tmpdir, _matplotlib_tmpdir
    _task_tmpdir = path or _os.environ.get('FASTGPT_TASK_TMPDIR') or '/tmp'
    try:
        _os.makedirs(_task_tmpdir, mode=0o700, exist_ok=True)
        _os.environ['HOME'] = _task_tmpdir
        _os.environ['TMPDIR'] = _task_tmpdir
        mpl_config_dir = _os.path.join(_task_tmpdir, 'matplotlib')
        mpl_cache_dir = _os.path.join(mpl_config_dir, 'cache')
        mpl_xdg_config_dir = _os.path.join(mpl_config_dir, 'config')
        mpl_tmp_dir = _os.path.join(mpl_config_dir, 'tmp')
        _os.makedirs(mpl_config_dir, mode=0o700, exist_ok=True)
        _os.makedirs(mpl_cache_dir, mode=0o700, exist_ok=True)
        _os.makedirs(mpl_xdg_config_dir, mode=0o700, exist_ok=True)
        _os.makedirs(mpl_tmp_dir, mode=0o700, exist_ok=True)
        _os.environ['MPLCONFIGDIR'] = mpl_config_dir
        _os.environ['XDG_CACHE_HOME'] = mpl_cache_dir
        _os.environ['XDG_CONFIG_HOME'] = mpl_xdg_config_dir
        _os.environ['MATPLOTLIB_TMPDIR'] = mpl_tmp_dir
        _matplotlib_tmpdir = mpl_tmp_dir
    except Exception as e:
        raise RuntimeError(f"Failed to initialize task temporary directory: {e}")


def _timeout_handler(signum, frame):
    global _timeout_stage
    _timeout_stage += 1
    if _timeout_stage >= 2:
        raise SystemExit("Script execution timed out (forced)")
    signal.alarm(1)
    raise TimeoutError("Script execution timed out")


def _install_audit_hook():
    """在闭包内固化所有审计依赖、内建函数与路径边界，防止篡改模块或共享 builtins 削弱审计钩子。"""
    global _audit_hook_installed
    if _audit_hook_installed:
        return
    _audit_hook_installed = True

    _isinstance = isinstance
    _str = str
    _int = int
    _bool = bool
    _len = len
    _any = any
    _tuple = tuple
    _list = list
    _runtime_error = RuntimeError
    _exception = Exception

    os_fspath = _os.fspath
    os_isabs = _os.path.isabs
    os_join = _os.path.join
    os_getcwd = _os.getcwd
    os_realpath = _os.path.realpath
    os_sep = _os.sep
    write_flag_mask = (
        _os.O_WRONLY
        | _os.O_RDWR
        | _os.O_CREAT
        | _os.O_APPEND
        | _os.O_TRUNC
    )
    getframe = sys._getframe
    bootstrap_file = __file__
    stdlib_prefixes = _stdlib_prefixes or _get_stdlib_prefixes()
    allowed_read_dir_prefixes = _tuple(
        (directory, directory.rstrip(os_sep) + os_sep) for directory in _allowed_read_dirs
    )
    allowed_read_files = _allowed_read_files
    allowed_metadata_dir_prefixes = _tuple(
        (directory, directory.rstrip(os_sep) + os_sep) for directory in _allowed_metadata_dirs
    )
    allowed_metadata_ancestors = _allowed_metadata_ancestors
    thin_fs_wrappers = _THIN_FS_WRAPPER_SUFFIXES
    thin_fs_wrapper_frozen = _THIN_FS_WRAPPER_FROZEN
    path_guard_state = [False]

    def resolve_path(path):
        global _path_guard
        try:
            path_text = os_fspath(path)
        except _exception:
            return None
        if not _isinstance(path_text, _str):
            return None
        prev_guard = _path_guard
        path_guard_state[0] = True
        _path_guard = True
        try:
            return os_realpath(path_text if os_isabs(path_text) else os_join(os_getcwd(), path_text))
        except _exception:
            return None
        finally:
            path_guard_state[0] = False
            _path_guard = prev_guard

    task_tmpdir_root = resolve_path(_task_tmpdir) if _task_tmpdir else ''
    task_tmpdir_prefix = task_tmpdir_root.rstrip(os_sep) + os_sep if task_tmpdir_root else ''

    def is_path_under_task_tmp(path):
        if not task_tmpdir_root:
            return False
        candidate = resolve_path(path)
        if candidate is None:
            return False
        return candidate == task_tmpdir_root or candidate.startswith(task_tmpdir_prefix)

    def is_allowed_runtime_read(path):
        if _isinstance(path, _int):
            return True
        candidate = resolve_path(path)
        if candidate is None:
            return False
        if candidate in allowed_read_files:
            return True
        for directory, prefix in allowed_read_dir_prefixes:
            if candidate == directory or candidate.startswith(prefix):
                return True
        return False

    def is_allowed_runtime_metadata(path):
        if _isinstance(path, _int):
            return True
        candidate = resolve_path(path)
        if candidate is None:
            return False
        if candidate in allowed_read_files or candidate in allowed_metadata_ancestors:
            return True
        for directory, prefix in allowed_read_dir_prefixes:
            if candidate == directory or candidate.startswith(prefix):
                return True
        for directory, prefix in allowed_metadata_dir_prefixes:
            if candidate == directory or candidate.startswith(prefix):
                return True
        return False

    def is_write_mode(mode):
        mode_text = _str(mode or 'r')
        return _any(flag in mode_text for flag in ('w', 'a', 'x', '+'))

    def is_write_flags(flags):
        try:
            flags_int = _int(flags)
        except _exception:
            return False
        return _bool(flags_int & write_flag_mask)

    def is_trusted_frame(filename):
        if not filename:
            return False
        if filename == bootstrap_file or filename.startswith('<frozen '):
            return True
        if 'site-packages' in filename or 'dist-packages' in filename:
            return True
        return _any(prefix and filename.startswith(prefix) for prefix in stdlib_prefixes)

    def is_direct_user_fs_access():
        try:
            frame = getframe(1)
            while frame:
                filename = frame.f_code.co_filename or ''
                normalized = filename.replace('\\', '/')
                if (
                    filename == bootstrap_file
                    or filename in thin_fs_wrapper_frozen
                    or _any(normalized.endswith(s) for s in thin_fs_wrappers)
                ):
                    frame = frame.f_back
                    continue
                return not is_trusted_frame(filename)
        except _exception:
            return True
        return True

    def is_called_from_matplotlib_font_manager():
        try:
            frame = getframe(2)
            while frame:
                filename = frame.f_code.co_filename or ''
                if filename.replace('\\', '/').endswith('/matplotlib/font_manager.py'):
                    return True
                frame = frame.f_back
        except _exception:
            return False
        return False

    def is_allowed_matplotlib_font_probe(event, args):
        if event != 'subprocess.Popen':
            return False
        if not is_called_from_matplotlib_font_manager():
            return False
        command = args[1] if _len(args) > 1 else args[0] if args else None
        if _isinstance(command, (_list, _tuple)):
            parts = [_str(item) for item in command]
        elif _isinstance(command, _str):
            parts = command.split()
        else:
            return False
        if parts[:2] == ['fc-list', '--help']:
            return True
        if parts[:2] == ['fc-list', '--format=%{file}\\n']:
            return True
        if parts == ['system_profiler', '-xml', 'SPFontsDataType']:
            return True
        return False

    read_events = frozenset({
        'os.listdir',
        'os.scandir',
        'os.chdir',
    })
    metadata_events = frozenset({
        'os.stat',
        'os.lstat',
        'os.access',
    })
    write_events = frozenset({
        'os.mkdir',
        'os.makedirs',
        'os.remove',
        'os.unlink',
        'os.rmdir',
        'os.rename',
        'os.replace',
        'os.symlink',
        'os.link',
        'os.truncate',
        'os.chmod',
        'os.chown',
        'os.utime',
        'shutil.rmtree',
    })
    pair_write_events = frozenset({'os.rename', 'os.replace', 'os.symlink', 'os.link'})

    def _audit(event, args):
        if path_guard_state[0]:
            return
        if event == 'open':
            path = args[0] if _len(args) > 0 else None
            mode = args[1] if _len(args) > 1 else 'r'
            flags = args[2] if _len(args) > 2 else 0
            if not is_path_under_task_tmp(path) and (is_write_mode(mode) or is_write_flags(flags)):
                raise _runtime_error("File writes are only allowed in the task temporary directory")
            if not is_path_under_task_tmp(path):
                if is_direct_user_fs_access() or not is_allowed_runtime_read(path):
                    raise _runtime_error("File system access is only allowed in the task temporary directory")
            return
        if event in read_events:
            path = args[0] if _len(args) > 0 else None
            if not is_path_under_task_tmp(path):
                if is_direct_user_fs_access() or not is_allowed_runtime_read(path):
                    raise _runtime_error("File system access is only allowed in the task temporary directory")
            return
        if event in metadata_events:
            path = args[0] if _len(args) > 0 else None
            if not is_path_under_task_tmp(path):
                if is_direct_user_fs_access() or not is_allowed_runtime_metadata(path):
                    raise _runtime_error("File system access is only allowed in the task temporary directory")
            return
        if event in write_events:
            path = args[0] if _len(args) > 0 else None
            target = args[1] if event in pair_write_events and _len(args) > 1 else None
            if not is_path_under_task_tmp(path) or (target is not None and not is_path_under_task_tmp(target)):
                raise _runtime_error("File system writes are only allowed in the task temporary directory")
            return
        if (
            event == 'os.system'
            or event.startswith('os.exec')
            or event.startswith('os.spawn')
            or event.startswith('os.posix_spawn')
            or event.startswith('socket.')
            or event.startswith('ctypes.')
        ):
            raise _runtime_error(f"Operation {event} is not allowed in sandbox")
        if event.startswith('subprocess.'):
            if is_allowed_matplotlib_font_probe(event, args):
                return
            raise _runtime_error(f"Operation {event} is not allowed in sandbox")

    sys.addaudithook(_audit)


def _create_user_helpers():
    """构建隔离的最小全局字典给用户态辅助函数，避免其 __globals__ 暴露 bootstrap 内部符号。"""
    clean_count_token = _types.FunctionType(
        count_token.__code__,
        {'_math': _math, 'isinstance': isinstance, 'str': str, 'len': len},
        'count_token',
        count_token.__defaults__,
    )
    clean_str_to_base64 = _types.FunctionType(
        str_to_base64.__code__,
        {'_base64': _base64},
        'str_to_base64',
        str_to_base64.__defaults__,
    )
    clean_create_hmac = _types.FunctionType(
        create_hmac.__code__,
        {
            '_time': _time,
            '_hmac': _hmac,
            '_base64': _base64,
            '_urllib_parse': _urllib_parse,
            'str': str,
            'int': int,
        },
        'create_hmac',
        create_hmac.__defaults__,
    )
    clean_delay = _types.FunctionType(
        delay.__code__,
        {'_time': _time, 'ValueError': ValueError},
        'delay',
        delay.__defaults__,
    )

    logs_ref = _logs
    log_state = [0, False]
    max_log_size = _MAX_LOG_SIZE

    def _isolated_print(*args, **kwargs):
        line = ' '.join(str(a) for a in args)
        if log_state[0] + len(line) <= max_log_size:
            logs_ref.append(line)
            log_state[0] += len(line)
        else:
            log_state[1] = True

    clean_print = _types.FunctionType(
        _isolated_print.__code__,
        {'str': str, 'len': len},
        'print',
        None,
        _isolated_print.__closure__,
    )

    request_limits_snapshot = dict(_REQUEST_LIMITS)
    json_dumps_fn = _original_json_dumps
    json_loads_fn = json.loads
    stdout_write = sys.stdout.write
    stdout_flush = sys.stdout.flush
    stdin_readline = sys.stdin.readline
    rpc_seq = [0]

    def _isolated_http_request(url, method='GET', headers=None, body=None, timeout=None, timeout_ms=None):
        if headers is None:
            headers = {}
        if body is not None:
            body_text = body if isinstance(body, str) else json_dumps_fn(body, ensure_ascii=False)
            if len(body_text.encode('utf-8')) > request_limits_snapshot['max_request_body_size']:
                raise RuntimeError("Request body too large")
        else:
            body_text = None
        rpc_seq[0] += 1
        req_id = f'http-{rpc_seq[0]}'
        stdout_write(json_dumps_fn({
            'type': 'http_request',
            'id': req_id,
            'payload': {
                'url': url,
                'method': method,
                'headers': headers,
                'body': body if body_text is None or isinstance(body, str) else body,
                'timeout': timeout,
                'timeoutMs': timeout_ms
            }
        }, ensure_ascii=False, default=str) + '\n')
        stdout_flush()

        while True:
            line = stdin_readline()
            if not line:
                raise RuntimeError('HTTP proxy response channel closed')
            try:
                msg = json_loads_fn(line)
            except Exception:
                continue
            if msg.get('type') != 'http_response' or msg.get('id') != req_id:
                continue
            if msg.get('success'):
                return msg.get('payload')
            raise RuntimeError(msg.get('message') or 'HTTP request failed')

    clean_http_request = _types.FunctionType(
        _isolated_http_request.__code__,
        {'isinstance': isinstance, 'str': str, 'len': len, 'RuntimeError': RuntimeError, 'Exception': Exception},
        'http_request',
        _isolated_http_request.__defaults__,
        _isolated_http_request.__closure__,
    )

    class _IsolatedSystemHelper:
        __slots__ = ()
        http_request = staticmethod(clean_http_request)
        httpRequest = staticmethod(clean_http_request)

    isolated_system_helper = _IsolatedSystemHelper()
    return {
        'count_token': clean_count_token,
        'str_to_base64': clean_str_to_base64,
        'create_hmac': clean_create_hmac,
        'delay': clean_delay,
        'print': clean_print,
        'http_request': clean_http_request,
        'system_helper': isolated_system_helper,
        'log_state': log_state,
    }


_PROTECTED_MODULES = [json, _math, _time, _base64, _hashlib, _hmac, _copy]


def _snapshot_modules():
    snapshots = []
    for mod in _PROTECTED_MODULES:
        attrs = {}
        for name in dir(mod):
            if not name.startswith('__'):
                try:
                    attrs[name] = getattr(mod, name)
                except Exception:
                    pass
        snapshots.append((mod, attrs))
    return snapshots


def _restore_modules(snapshots):
    for mod, attrs in snapshots:
        current_names = set(n for n in dir(mod) if not n.startswith('__'))
        original_names = set(attrs.keys())
        for name in current_names - original_names:
            try:
                delattr(mod, name)
            except Exception:
                pass
        for name, val in attrs.items():
            try:
                setattr(mod, name, val)
            except Exception:
                pass


def _call_main(user_main, variables):
    sig = _inspect_mod.signature(user_main)
    params = list(sig.parameters.keys())

    if len(params) == 0:
        return user_main()
    if len(params) == 1:
        p = params[0]
        if p in variables:
            return user_main(variables[p])
        return user_main(variables)

    for p in params:
        if p not in variables and sig.parameters[p].default is _inspect_mod.Parameter.empty:
            raise TypeError(f"Missing required argument: '{p}'")
    call_kwargs = {p: variables[p] for p in params if p in variables}
    return user_main(**call_kwargs)


def _run_task(msg):
    global _allowed_modules, _builtins_proxy, _operator_proxy, _stdlib_prefixes, _allowed_read_dirs, _allowed_read_files, _allowed_metadata_dirs, _allowed_metadata_ancestors, _request_count, _logs, _logs_truncated, _timeout_stage
    _allowed_modules = set(msg.get('allowedModules', []))
    _init_request_limits(msg.get('requestLimits'))
    _request_count = 0
    _logs = []
    _logs_truncated = False
    _timeout_stage = 0

    code = msg.get('code', '')
    variables = msg.get('variables', {})
    timeout_ms = msg.get('timeoutMs', 10000)
    timeout_s = max(1, -(-timeout_ms // 1000))

    snapshots = _snapshot_modules()
    user_helpers = None

    try:
        _init_native_isolation(msg.get('isolation') or {})
        _init_task_tmpdir(msg.get('taskTmpDir'))
        _stdlib_prefixes = _get_stdlib_prefixes()
        _allowed_read_dirs, _allowed_read_files = _collect_allowed_read_targets()
        _allowed_metadata_dirs, _allowed_metadata_ancestors = _collect_allowed_metadata_targets(
            _allowed_read_dirs
        )
        _install_os_guards()
        _install_matplotlib_tmpdir_patch()

        _builtins_proxy = _create_builtins_proxy(_builtins)
        _operator_proxy = _create_operator_proxy(_original_import('operator', {}, {}, [], 0))
        user_helpers = _create_user_helpers()

        _builtins.__import__ = _safe_import
        _builtins.print = user_helpers['print']

        signal.signal(signal.SIGALRM, _timeout_handler)
        signal.alarm(timeout_s)

        safe_builtins = {}
        for name in dir(_builtins):
            if name.startswith('_') and name not in (
                '__name__', '__doc__', '__import__', '__build_class__',
            ):
                continue
            if name in _FORBIDDEN_BUILTINS:
                continue
            safe_builtins[name] = getattr(_builtins, name)
        safe_builtins['__import__'] = _safe_import
        safe_builtins['__build_class__'] = _builtins.__build_class__
        safe_builtins['open'] = _restricted_open
        safe_builtins['getattr'] = _safe_getattr
        safe_builtins['setattr'] = _safe_setattr
        safe_builtins['delattr'] = _safe_delattr
        safe_builtins['print'] = user_helpers['print']

        class _SafeObject(object):
            __subclasses__ = None
        safe_builtins['object'] = _SafeObject

        exec_globals = {
            '__builtins__': safe_builtins,
            'variables': variables,
            'SystemHelper': user_helpers['system_helper'],
            'system_helper': user_helpers['system_helper'],
            'task_tmpdir': _task_tmpdir,
            'count_token': user_helpers['count_token'],
            'str_to_base64': user_helpers['str_to_base64'],
            'create_hmac': user_helpers['create_hmac'],
            'delay': user_helpers['delay'],
            'http_request': user_helpers['http_request'],
            'print': user_helpers['print'],
            'json': json,
            'math': _math,
            'time': _time,
        }
        reserved_keys = frozenset(exec_globals.keys())
        for k, v in variables.items():
            if k not in reserved_keys:
                exec_globals[k] = v

        _validate_user_code(code)
        _install_audit_hook()
        exec(code, exec_globals)

        user_main = exec_globals.get('main')
        if user_main is None:
            raise RuntimeError("No 'main' function defined")

        result = _call_main(user_main, variables)
        signal.alarm(0)
        _write_result({'success': True, 'data': {'codeReturn': result, 'log': '\n'.join(_logs)}})
    except (Exception, SystemExit) as e:
        signal.alarm(0)
        if user_helpers is not None:
            _logs_truncated = user_helpers['log_state'][1]
        _write_result({'success': False, 'message': _format_execution_error(e)})
    finally:
        _restore_modules(snapshots)
        _builtins.__import__ = _original_import
        _builtins.open = _original_open


def _run_warm_worker(init_msg):
    try:
        _init_native_isolation(init_msg.get('isolation') or {})
        sys.stdout.write(_original_json_dumps({'type': 'ready'}, ensure_ascii=False) + '\n')
        sys.stdout.flush()
    except (Exception, SystemExit) as e:
        _write_result({'success': False, 'message': str(e)})
        return

    line = sys.stdin.readline()
    if not line:
        _write_result({'success': False, 'message': 'Missing task input'})
        return
    try:
        msg = json.loads(line)
    except Exception as e:
        _write_result({'success': False, 'message': f'Invalid JSON input: {e}'})
        return
    _run_task(msg)


def main():
    line = sys.stdin.readline()
    if not line:
        _write_result({'success': False, 'message': 'Missing task input'})
        return
    try:
        msg = json.loads(line)
    except Exception as e:
        _write_result({'success': False, 'message': f'Invalid JSON input: {e}'})
        return
    if msg.get('type') == 'init':
        _run_warm_worker(msg)
        return
    _run_task(msg)


if __name__ == '__main__':
    main()
