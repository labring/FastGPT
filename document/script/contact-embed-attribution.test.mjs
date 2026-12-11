import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const React = require('react');
const jsxRuntime = require('react/jsx-runtime');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { appendSourcePagePathToContactUrl } = require('../lib/docs-locale.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOC_ROOT = path.resolve(__dirname, '..');

function loadCommercialContactDialog(getPathname) {
  const filename = path.join(DOC_ROOT, 'components/docs/CommercialContactDialog.tsx');
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX
    }
  });
  const exports = {};
  const imports = {
    'lucide-react': { X: () => React.createElement('span', null, 'x') },
    'next/navigation': { usePathname: getPathname },
    react: React,
    'react/jsx-runtime': jsxRuntime,
    '@/lib/docs-locale': { appendSourcePagePathToContactUrl }
  };
  vm.runInNewContext(
    outputText,
    {
      exports,
      require: (id) => {
        assert.ok(Object.hasOwn(imports, id), `Unexpected import: ${id}`);
        return imports[id];
      }
    },
    { filename }
  );
  return exports.CommercialContactDialog;
}

test('appendSourcePagePathToContactUrl attaches unprefixed docs pathname and preserves query/hash', () => {
  assert.equal(
    appendSourcePagePathToContactUrl(
      'https://fastgpt.cn/contact/embed?source=docs&utm_source=docs&utm_campaign=docs_toc_cta#form',
      '/self-host/deploy/docker'
    ),
    'https://fastgpt.cn/contact/embed?source=docs&utm_source=docs&utm_campaign=docs_toc_cta&source_page_path=%2Fself-host%2Fdeploy%2Fdocker#form'
  );
  assert.equal(
    appendSourcePagePathToContactUrl(
      'https://fastgpt.cn/contact/embed?source=docs',
      '/zh-CN/guide/version/commercial?tab=1#top'
    ),
    'https://fastgpt.cn/contact/embed?source=docs&source_page_path=%2Fguide%2Fversion%2Fcommercial'
  );
  assert.equal(
    appendSourcePagePathToContactUrl(
      'https://fastgpt.io/contact/embed?source=docs',
      '/en/openapi/intro'
    ),
    'https://fastgpt.io/contact/embed?source=docs&source_page_path=%2Fopenapi%2Fintro'
  );
  // Respect an explicit source_page_path already present on the URL
  assert.equal(
    appendSourcePagePathToContactUrl(
      'https://fastgpt.cn/contact/embed?source=docs&source_page_path=%2Fcustom',
      '/guide/getting-started'
    ),
    'https://fastgpt.cn/contact/embed?source=docs&source_page_path=%2Fcustom'
  );
  // Reject double-slash protocol-relative paths and handle invalid/empty inputs gracefully
  assert.equal(
    appendSourcePagePathToContactUrl('https://fastgpt.cn/contact/embed?source=docs', '//evil.test'),
    'https://fastgpt.cn/contact/embed?source=docs'
  );
  assert.equal(
    appendSourcePagePathToContactUrl('https://fastgpt.cn/contact/embed?source=docs', ''),
    'https://fastgpt.cn/contact/embed?source=docs'
  );
  assert.equal(
    appendSourcePagePathToContactUrl('not-a-url', '/guide/getting-started'),
    'not-a-url'
  );
});

test('CommercialContactDialog updates rendered iframe src when pathname changes', () => {
  let activePathname = '/self-host/deploy/docker';
  const CommercialContactDialog = loadCommercialContactDialog(() => activePathname);
  const baseProps = {
    url: 'https://fastgpt.cn/contact/embed?source=docs&utm_source=docs',
    title: '联系 FastGPT',
    description: '我们将在 1～3 个工作日内与您取得联系',
    closeLabel: '关闭咨询窗口',
    showTrigger: false
  };

  const firstHtml = renderToStaticMarkup(React.createElement(CommercialContactDialog, baseProps));
  assert.match(
    firstHtml,
    /src="https:\/\/fastgpt\.cn\/contact\/embed\?source=docs&amp;utm_source=docs&amp;source_page_path=%2Fself-host%2Fdeploy%2Fdocker"/
  );

  activePathname = '/zh-CN/guide/version/commercial';
  const secondHtml = renderToStaticMarkup(React.createElement(CommercialContactDialog, baseProps));
  assert.match(
    secondHtml,
    /src="https:\/\/fastgpt\.cn\/contact\/embed\?source=docs&amp;utm_source=docs&amp;source_page_path=%2Fguide%2Fversion%2Fcommercial"/
  );
});
