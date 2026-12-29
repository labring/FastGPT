#!/bin/bash
set -e

echo "Building sandbox..."

# 清理旧的构建产物
rm -rf dist

if [ "${SANDBOX_BUILD_NATIVE_PYTHON:-}" = "true" ]; then
  echo "Building native Python sandbox library..."
  pnpm run build:native:python
fi

if [ "${SANDBOX_BUILD_NATIVE_JS:-}" = "true" ]; then
  echo "Building native JS sandbox addon..."
  pnpm run build:native:js
fi

# 编译入口（配置见 tsdown.config.ts）：
#   - 打包 index、scheduler 与 worker 入口
#   - 所有 npm 依赖均打入 bundle（noExternal），仅保留 Node 内置模块外部化
#   - 扁平输出到 dist 根目录
echo "Building entries..."
pnpm exec tsdown

# package.json 已声明 type:module，直接改后缀为 .js
mv dist/index.mjs dist/index.js
mv dist/scheduler.mjs dist/scheduler.js
mv dist/worker.mjs dist/worker.js
mv dist/python-isolated-runner.mjs dist/python-isolated-runner.js

# Python bootstrap 不需要编译，直接复制
echo "Copying Python runtime files..."
cp src/isolated/python-bootstrap.py dist/python-bootstrap.py
if [ -f src/isolated/fastgpt_python_sandbox.so ]; then
  cp src/isolated/fastgpt_python_sandbox.so dist/fastgpt_python_sandbox.so
fi
if [ -f src/isolated/fastgpt_js_sandbox.node ]; then
  cp src/isolated/fastgpt_js_sandbox.node dist/fastgpt_js_sandbox.node
fi
if [ -f src/isolated/fastgpt_js_launcher ]; then
  cp src/isolated/fastgpt_js_launcher dist/fastgpt_js_launcher
fi

echo ""
echo "Build complete!"
echo "  - index.js:  $(du -h dist/index.js | cut -f1)"
echo "  - worker.js: $(du -h dist/worker.js | cut -f1)"
echo "  - python-isolated-runner.js: $(du -h dist/python-isolated-runner.js | cut -f1)"
echo "  - python-bootstrap.py: $(du -h dist/python-bootstrap.py | cut -f1)"
if [ -f dist/fastgpt_python_sandbox.so ]; then
  echo "  - fastgpt_python_sandbox.so: $(du -h dist/fastgpt_python_sandbox.so | cut -f1)"
fi
if [ -f dist/fastgpt_js_sandbox.node ]; then
  echo "  - fastgpt_js_sandbox.node: $(du -h dist/fastgpt_js_sandbox.node | cut -f1)"
fi
if [ -f dist/fastgpt_js_launcher ]; then
  echo "  - fastgpt_js_launcher: $(du -h dist/fastgpt_js_launcher | cut -f1)"
fi
echo ""
echo "ℹ️  worker 通过 safeRequire(name) 在运行时动态加载白名单模块"
echo "   （lodash/dayjs/moment/uuid/crypto-js/qs），这些依赖必须以 node_modules"
echo "   形式存在于运行时，由 runtime.package.json 在 runner 阶段安装。"
