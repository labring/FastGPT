/**
 * API 测试 - 使用 app.request() 直接测试 Hono 路由
 * 无需启动服务或配置 CODE_SANDBOX_URL
 */
import { serve, type ServerType } from '@hono/node-server';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { app, poolReady } from '../../src/index';
import { env } from '../../src/env';
import { ProcessPool } from '../../src/pool/process-pool';
import { PythonIsolatedRunner } from '../../src/isolated/python-isolated-runner';

type RunWindow = {
  label: string;
  startedAt: number;
  finishedAt: number;
};

type SandboxResponse = {
  success: boolean;
  data?: {
    codeReturn: RunWindow;
    log: string;
  };
  message?: string;
};

const delayCode = `
async function main(v) {
  const startedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, v.delayMs));
  return {
    label: v.label,
    startedAt,
    finishedAt: Date.now()
  };
}
`;

function hasOverlap(a: RunWindow, b: RunWindow) {
  return a.startedAt < b.finishedAt && b.startedAt < a.finishedAt;
}

function closeServer(server: ServerType) {
  return new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/** 构造请求 headers，自动带上 auth（如果配置了 token） */
function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  if (env.SANDBOX_TOKEN) {
    h['Authorization'] = `Bearer ${env.SANDBOX_TOKEN}`;
  }
  return h;
}

async function executeJs(code: string, variables: Record<string, any> = {}, queueId?: string) {
  const res = await app.request('/sandbox/js', {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ code, variables, queueId })
  });

  return res.json();
}

describe('API Routes', () => {
  beforeAll(async () => {
    await poolReady;
  }, 30000);

  it.each([
    ['js', ProcessPool.prototype],
    ['python', PythonIsolatedRunner.prototype]
  ] as const)('%s 只向执行器传递任务参数，不接受请求携带的内网白名单', async (engine, runner) => {
    const execute = vi.spyOn(runner, 'execute').mockResolvedValue({ success: true });
    const task = { code: 'main', variables: {}, queueId: 'test' };
    try {
      const response = await app.request('/sandbox/' + engine, {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ...task, internalIpAllowlist: ['https://api.example.org'] })
      });
      expect(response.status).toBe(200);
      expect(execute).toHaveBeenCalledExactlyOnceWith(task);
    } finally {
      execute.mockRestore();
    }
  });

  // ===== Health =====
  it('GET /health 返回 200', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('ok');
    expect(data.pools.js.total).toBeGreaterThan(0);
    expect(data.pools.python.ready).toBe(true);
    expect(data.pools.python.total).toBeGreaterThan(0);
  });

  // ===== JS =====
  it('POST /sandbox/js 正常执行', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main(v) { return { hello: v.name } }',
        variables: { name: 'world' }
      })
    });
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.data.codeReturn.hello).toBe('world');
  });

  it('POST /sandbox/js 忽略额外参数', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main(v) { return { ok: true } }',
        variables: {}
      })
    });
    const data = await res.json();
    expect(data.success).toBe(true);
  });

  it('POST /sandbox/js 接受 queueId 正常执行', async () => {
    const data = await executeJs(
      'async function main(v) { return { ok: true, name: v.name } }',
      { name: 'queue' },
      'team-queue-test'
    );

    expect(data.success).toBe(true);
    expect(data.data.codeReturn).toEqual({ ok: true, name: 'queue' });
  });

  it('POST /sandbox/js 安全拦截', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main() { require("child_process"); return {} }',
        variables: {}
      })
    });
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toContain('not allowed');
  });

  it('POST /sandbox/js 拦截动态 import 语法变体', async () => {
    const payloads = [
      'async function main() { await import("child_process"); return {} }',
      'async function main() { await import/**/("child_process"); return {} }',
      'async function main() { await import/* comment */("child_process"); return {} }',
      'async function main() { await import/* comment */\n("child_process"); return {} }',
      'async function main() { await import// comment\n("child_process"); return {} }'
    ];

    for (const code of payloads) {
      const data = await executeJs(code);
      expect(data.success).toBe(false);
      expect(data.message).toContain('Dynamic import() is not allowed');
    }
  });

  it('POST /sandbox/js 允许字符串和注释中出现 import 文本', async () => {
    const data = await executeJs(`
      async function main() {
        const text = "import/**/('child_process')";
        /* import("child_process") */
        return { text };
      }
    `);

    expect(data.success).toBe(true);
    expect(data.data.codeReturn.text).toBe("import/**/('child_process')");
  });

  it('POST /sandbox/js 禁止 eval 生成代码', async () => {
    const data = await executeJs('async function main() { return eval("1 + 1"); }');

    expect(data.success).toBe(false);
    expect(data.message).toContain('eval() is not allowed');
  });

  it('POST /sandbox/js 禁止通过 constructor 链恢复代码生成能力', async () => {
    const payloads = [
      `async function main() {
        try { Object.constructor.constructor('return process')(); return { escaped: true }; }
        catch (e) { return { escaped: false }; }
      }`,
      `async function main() {
        try { require.__proto__.constructor('return process')(); return { escaped: true }; }
        catch (e) { return { escaped: false }; }
      }`,
      `async function main() {
        try { await (async function(){}).constructor('return import("child_process")')(); return { escaped: true }; }
        catch (e) { return { escaped: false }; }
      }`,
      `async function main() {
        try { (function*(){}).constructor('yield 1')(); return { escaped: true }; }
        catch (e) { return { escaped: false }; }
      }`
    ];

    for (const code of payloads) {
      const data = await executeJs(code);
      expect(data.success).toBe(true);
      expect(data.data.codeReturn.escaped).toBe(false);
    }
  });

  it('POST /sandbox/js 禁止 setTimeout 字符串代码执行', async () => {
    const data = await executeJs(`async function main() {
      setTimeout('return process', 0);
      return {};
    }`);

    expect(data.success).toBe(false);
    expect(data.message).toContain('setTimeout expects a function');
  });

  it('POST /sandbox/js 禁止通过 require.cache 拿到原始 require', async () => {
    const data = await executeJs(`
      async function main() {
        const moduleWithRequire = Object.values(require.cache ?? {}).find(
          (item) => item && typeof item.require === 'function'
        );
        if (!moduleWithRequire) {
          return {
            escaped: false,
            cacheType: typeof require.cache,
            extensionsType: typeof require.extensions,
            mainType: typeof require.main
          };
        }
        const cp = moduleWithRequire.require('child_process');
        return { escaped: true, out: cp.execSync('id').toString() };
      }
    `);

    expect(data.success).toBe(true);
    expect(data.data.codeReturn).toEqual({
      escaped: false,
      cacheType: 'undefined',
      extensionsType: 'undefined',
      mainType: 'undefined'
    });
  });

  it('POST /sandbox/js require.resolve 同样遵循模块白名单', async () => {
    const data = await executeJs(
      'async function main() { return require.resolve("child_process"); }'
    );

    expect(data.success).toBe(false);
    expect(data.message).toContain("Module 'child_process' is not allowed");
  });

  it('POST /sandbox/js 禁止篡改 SystemHelper', async () => {
    const data = await executeJs(`
      async function main() {
        try {
          SystemHelper.httpRequest = async () => ({ status: 200, data: 'polluted' });
        } catch {}
        return { same: SystemHelper.httpRequest === httpRequest };
      }
    `);

    expect(data.success).toBe(true);
    expect(data.data.codeReturn.same).toBe(true);
  });

  // ===== Python =====
  it('POST /sandbox/python 正常执行', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'def main(variables):\n    return {"hello": variables["name"]}',
        variables: { name: 'world' }
      })
    });
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.data.codeReturn.hello).toBe('world');
  });

  it('POST /sandbox/python 安全拦截', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'import os\ndef main(v):\n    return {}',
        variables: {}
      })
    });
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toContain('not in the allowlist');
  });

  // ===== Modules =====
  it('GET /sandbox/modules 返回可用模块列表', async () => {
    const res = await app.request('/sandbox/modules', {
      headers: headers()
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.data.js).toEqual(env.SANDBOX_JS_ALLOWED_MODULES);
    expect(data.data.builtinGlobals).toContain('SystemHelper.httpRequest');
    expect(data.data.python).toEqual(env.SANDBOX_PYTHON_ALLOWED_MODULES);
  });
});

describe('HTTP queueId integration', () => {
  let server: ServerType | undefined;
  let baseUrl = '';

  beforeAll(async () => {
    await poolReady;

    const info = await new Promise<{ port: number }>((resolve) => {
      server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (address) => {
        resolve({ port: address.port });
      });
    });
    baseUrl = `http://127.0.0.1:${info.port}`;
  }, 30000);

  afterAll(async () => {
    if (server) {
      await closeServer(server);
    }
  });

  async function runJs({
    label,
    queueId,
    delayMs = 300
  }: {
    label: string;
    queueId?: string;
    delayMs?: number;
  }) {
    const res = await fetch(`${baseUrl}/sandbox/js`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.SANDBOX_TOKEN ? { Authorization: `Bearer ${env.SANDBOX_TOKEN}` } : {})
      },
      body: JSON.stringify({
        code: delayCode,
        variables: { label, delayMs },
        queueId
      })
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as SandboxResponse;
    expect(body.success).toBe(true);
    expect(body.data?.codeReturn.label).toBe(label);
    return body.data!.codeReturn;
  }

  it('同一 queueId 的真实 HTTP 请求会串行进入执行流程', async () => {
    const queueId = `same-${Date.now()}`;
    const [first, second] = await Promise.all([
      runJs({ label: 'first', queueId }),
      runJs({ label: 'second', queueId })
    ]);

    expect(hasOverlap(first, second)).toBe(false);
  });

  it('不同 queueId 的真实 HTTP 请求可以并行执行', async () => {
    const [first, second] = await Promise.all([
      runJs({ label: 'queue-a', queueId: `queue-a-${Date.now()}` }),
      runJs({ label: 'queue-b', queueId: `queue-b-${Date.now()}` })
    ]);

    expect(hasOverlap(first, second)).toBe(true);
  });

  it('未传 queueId 的真实 HTTP 请求不受 queueId 并发限制', async () => {
    const [first, second] = await Promise.all([
      runJs({ label: 'no-queue-a' }),
      runJs({ label: 'no-queue-b' })
    ]);

    expect(hasOverlap(first, second)).toBe(true);
  });
});

// ===== 错误处理安全 =====
describe('API 错误处理安全', () => {
  beforeAll(async () => {
    await poolReady;
  }, 30000);

  it('JS 执行异常返回堆栈和失败前输出', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main() { console.log("before failure"); null.x; }',
        variables: {}
      })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(false);
    // 失败诊断通过 message 返回；匹配用户函数帧，避免依赖构建产物路径。
    expect(data.message).toContain('TypeError:');
    expect(data.message).toContain('at main');
    expect(data.message).toContain('Console output:\nbefore failure');
  });

  it('Python 执行异常返回堆栈和失败前输出', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'def main():\n    print("before failure")\n    raise ValueError("execution failed")',
        variables: {}
      })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toContain('Traceback (most recent call last):');
    expect(data.message).toContain('ValueError: execution failed');
    expect(data.message).toContain('line 3, in main');
    expect(data.message).toContain('Console output:\nbefore failure');
  });

  it('无效 JSON body 返回 400', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: 'this is not json'
    });
    // Hono 解析 JSON 失败会抛异常，被 catch 捕获返回报错
    // 或者 zod 校验失败返回 400
    expect([400, 200]).toContain(res.status);
    const data = await res.json();
    if (res.status === 400) {
      expect(data.success).toBe(false);
      expect(data.message).toMatch(/invalid|validation/i);
    } else {
      // catch 分支
      expect(data.success).toBe(false);
      expect(data.message).toContain('is not valid JSON');
    }
  });

  it('超大 JSON body 在进入执行前返回 413', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main() { return { ok: true } }',
        variables: { text: 'x'.repeat(1024 * 1024 + 1) }
      })
    });
    const data = await res.json();

    expect(res.status).toBe(413);
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/body too large/i);
  });
});

// ===== Zod 校验失败（有效 JSON 但 schema 不匹配） =====
describe('API Zod 校验失败', () => {
  beforeAll(async () => {
    await poolReady;
  }, 30000);

  it('JS: code 为数字返回 400', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ code: 123, variables: {} })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/Invalid request/i);
  });

  it('JS: 缺少 code 字段返回 400', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ variables: {} })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/Invalid request/i);
  });

  it('JS: code 为空字符串返回 400', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ code: '', variables: {} })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
  });

  it('JS: queueId 非字符串返回 400', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        code: 'async function main() { return { ok: true } }',
        variables: {},
        queueId: 123
      })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/Invalid request/i);
  });

  it('Python: code 为数字返回 400', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ code: 123, variables: {} })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/Invalid request/i);
  });

  it('Python: 缺少 code 字段返回 400', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ variables: {} })
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.success).toBe(false);
    expect(data.message).toMatch(/Invalid request/i);
  });

  it('Python: 无效 JSON body 返回错误', async () => {
    const res = await app.request('/sandbox/python', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: 'this is not json'
    });
    const data = await res.json();
    expect(data.success).toBe(false);
  });
});

/**
 * Auth 测试
 * 默认 SANDBOX_TOKEN 为空，auth 中间件不启用。
 * 设置 SANDBOX_TOKEN=xxx 运行可测试鉴权逻辑。
 */
describe.skipIf(!env.SANDBOX_TOKEN)('API Auth (requires SANDBOX_TOKEN)', () => {
  it('无 Token 返回 401', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'async function main() { return {} }',
        variables: {}
      })
    });
    expect(res.status).toBe(401);
  });

  it('错误 Token 返回 401', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token'
      },
      body: JSON.stringify({
        code: 'async function main() { return {} }',
        variables: {}
      })
    });
    expect(res.status).toBe(401);
  });

  it('正确 Token 返回 200', async () => {
    const res = await app.request('/sandbox/js', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SANDBOX_TOKEN}`
      },
      body: JSON.stringify({
        code: 'async function main() { return { ok: true } }',
        variables: {}
      })
    });
    const data = await res.json();
    expect(data.success).toBe(true);
  });
});
