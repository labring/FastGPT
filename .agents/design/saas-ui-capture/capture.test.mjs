import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { privacyPatterns, redactUrl, applyPrivacyMasks, restorePrivacyMasks, isCaptureTargetVisible } from './capture.mjs';

const redact = (value) => privacyPatterns.reduce((text, [source, flags, replacement]) =>
  text.replace(new RegExp(source, flags), replacement), value);
const secret = 'SyntheticSecret0123456789';
for (const value of [
  `https://mcp.fastgpt.cn/${secret}/sse`,
  `https://cloud.fastgpt.cn/api/mcp/app/${secret}/mcp`,
  `https://cloud.fastgpt.cn/api/system/file/d/${secret}.signed-link`,
  `https://cloud.fastgpt.cn/chat/share?shareId=${secret}`,
  `https://cloud.fastgpt.cn/account/team?invitelinkid=${secret}`,
  `https://cloud.fastgpt.cn/api/plugin/debug-channel/connection-key/exchange?connectionKey=${secret}`,
  `fastgpt-${secret}`, `sk-${secret}`, `shareChat-${secret}`
]) {
  assert.ok(!redact(value).includes(secret), value);
}
assert.equal(redact('13800138000'), '1**********');
assert.equal(redact('test@example.com'), '***@***');
assert.equal(redact('127.0.0.1'), '***.***.***.***');
assert.equal(redact('UI-CAPTURE-20261015 0.0065 5760 × 3600'),
  'UI-CAPTURE-20261015 0.0065 5760 × 3600');
assert.equal(redactUrl(`https://cloud.fastgpt.cn/account/team?invitelinkid=${secret}&teamTab=member`).search,
  '?invitelinkid=REDACTED&teamTab=member');
assert.equal(redactUrl(`https://cloud.fastgpt.cn/api/system/file/d/${secret}`).pathname,
  '/api/system/file/d/REDACTED');

const textNode = { data: '13800138000', isConnected: true };
const input = { value: 'test@example.com', isConnected: true };
const scope = { contains: () => true };
const context = {
  window: {}, NodeFilter: { SHOW_TEXT: 4 },
  document: {
    body: {},
    querySelectorAll(selector) {
      if (selector === '.form') return [scope];
      assert.ok(selector.includes(':not([type="file"])'));
      return [input];
    },
    createTreeWalker() {
      let visited = false;
      return { currentNode: textNode, nextNode: () => !visited && (visited = true) };
    }
  },
  settings: { selectors: ['.form'], patterns: privacyPatterns }
};
const mask = `(${applyPrivacyMasks})(settings)`;
const restore = `(${restorePrivacyMasks})()`;
runInNewContext(mask, context);
assert.equal(input.value, '已脱敏');
runInNewContext(restore, context);
assert.equal(textNode.data, '13800138000');
assert.equal(input.value, 'test@example.com');

Object.defineProperty(input, 'value', {
  get: () => 'test@example.com',
  set: () => { throw new Error('Synthetic DOM mutation failure'); }
});
assert.throws(() => runInNewContext(mask, context), /Synthetic DOM mutation failure/);
runInNewContext(restore, context);
assert.equal(textNode.data, '13800138000');
assert.equal(context.window.__fastgptCaptureMasks, undefined);
console.log('Privacy pattern checks passed.');

const menu = {
  parentElement: null,
  getBoundingClientRect: () => ({ width: 100, height: 50, left: 20, top: 20, right: 120, bottom: 70 })
};
const visibilityContext = {
  document: { querySelector: () => menu }, innerWidth: 1440, innerHeight: 900,
  getComputedStyle: () => ({ display: 'block', visibility: 'hidden', opacity: '1' })
};
const visible = `(${isCaptureTargetVisible})('.menu')`;
assert.equal(runInNewContext(visible, visibilityContext), false);
visibilityContext.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
assert.equal(runInNewContext(visible, visibilityContext), true);
menu.parentElement = { parentElement: null };
visibilityContext.getComputedStyle = (node) => ({ display: node === menu ? 'block' : 'none', visibility: 'visible', opacity: '1' });
assert.equal(runInNewContext(visible, visibilityContext), false);
