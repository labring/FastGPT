import { readFile, writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

export const outputDirectory = '/Users/longnv/Downloads/FastGPT-SaaS-UI-20261015';

// Serialize the same rules into the page so text and input masks stay consistent.
export const privacyPatterns = [
  [/\b1[3-9]\d{8,9}\b/g, '1**********'],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '***@***'],
  [/(shareId=)[A-Za-z0-9_-]+/gi, '$1REDACTED'],
  [/(invitelinkid=)[^\s&#"<>]+/gi, '$1REDACTED'],
  [/(connectionKey=)[^\s&#"<>]+/gi, '$1REDACTED'],
  [/(\/api\/mcp\/app\/)[A-Za-z0-9_-]+/g, '$1REDACTED'],
  [/(\/api\/system\/file\/d\/)[A-Za-z0-9_.-]+/g, '$1REDACTED'],
  [/\/[A-Za-z0-9_-]{16,}\/sse\b/g, '/REDACTED/sse'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '***.***.***.***'],
  [/shareChat-[A-Za-z0-9_-]+/g, 'shareChat-REDACTED'],
  [/\b(?:sk|fastgpt)-[A-Za-z0-9_-]{12,}\b/g, 'KEY-REDACTED']
].map(([pattern, replacement]) => [pattern.source, pattern.flags, replacement]);

/** Remove credentials from screenshot navigation metadata. */
export function redactUrl(value) {
  const url = new URL(value);
  url.pathname = privacyPatterns.reduce((path, [source, flags, replacement]) =>
    path.replace(new RegExp(source, flags), replacement), url.pathname);
  for (const key of [...url.searchParams.keys()]) {
    if (/token|secret|key|code|shareId|invitelinkid/i.test(key)) url.searchParams.set(key, 'REDACTED');
  }
  return url;
}

/** Apply reversible text masks inside the browser; record changes before mutation. */
export function applyPrivacyMasks({ selectors, patterns }) {
  const changes = [];
  window.__fastgptCaptureMasks = changes;
  const redact = (value) => patterns.reduce((text, [source, flags, replacement]) =>
    text.replace(new RegExp(source, flags), replacement), value);
  const selected = selectors.flatMap((selector) => [...document.querySelectorAll(selector)]);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement?.closest('script, style')) continue;
    const original = node.data;
    const masked = selected.some((element) => element.contains(node))
      ? original.replace(/\S+/g, '已脱敏')
      : redact(original);
    if (original !== masked) {
      changes.push({ node, property: 'data', original, masked });
      node.data = masked;
    }
  }
  for (const node of document.querySelectorAll('input:not([type="password"]):not([type="file"]), textarea')) {
    const original = node.value;
    const masked = selected.some((element) => element === node || element.contains(node))
      ? '已脱敏'
      : redact(original);
    if (original !== masked) {
      changes.push({ node, property: 'value', original, masked });
      node.value = masked;
    }
  }
  return changes.length;
}

/** Restore original values while preserving any concurrent application updates. */
export function restorePrivacyMasks() {
  for (const { node, property, original, masked } of window.__fastgptCaptureMasks || []) {
    if (node.isConnected && node[property] === masked) node[property] = original;
  }
  delete window.__fastgptCaptureMasks;
}

/** Require the target and its ancestors to be visible inside the captured viewport. */
export function isCaptureTargetVisible(selector) {
  const target = document.querySelector(selector);
  if (!target) return false;
  for (let node = target; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
  }
  const box = target.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
    box.right <= innerWidth && box.bottom <= innerHeight;
}

/** Capture verified high-resolution browser pixels and restore temporary privacy masks. */
export async function capture(page, { id, title, readySelector, ...metadata }) {
  assert.match(id, /^[A-Z]+-\d{3}$/);
  const sessionPath = `${outputDirectory}/session.json`;
  const session = JSON.parse(await readFile(sessionPath, 'utf8'));
  assert.ok(!session.captures.some((item) => item.id === id), `Duplicate capture: ${id}`);
  // Set metrics before UI actions in the caller; avoid reflowing an already-ready overlay.
  const metricsReady = await page.evaluate(() =>
    innerWidth === 1440 && innerHeight === 900 && devicePixelRatio === 4);
  if (!metricsReady) {
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 4, mobile: false
    });
  }
  await page.waitForFunction(() => document.fonts.status === 'loaded');
  await page.waitForFunction(() => document.getAnimations().every((animation) =>
    animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity
  ), undefined, { timeout: 10000 });
  if (readySelector) await page.waitForFunction(isCaptureTargetVisible, readySelector, { timeout: 10000 });
  const view = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, x: scrollX, y: scrollY,
    devicePixelRatio, url: location.href
  }));
  assert.equal(view.width, 1440);
  assert.equal(view.height, 900);
  try {
    const maskedCount = await page.evaluate(applyPrivacyMasks, {
      selectors: metadata.redactSelectors || [], patterns: privacyPatterns
    });
    await page.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (readySelector) assert.ok(await page.evaluate(isCaptureTargetVisible, readySelector), 'Capture target became hidden');
    const result = await page.cdp('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: false
    });
    const png = Buffer.from(result.data, 'base64');
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 5760);
    assert.equal(png.readUInt32BE(20), 3600);
    const folder = `${outputDirectory}/screenshots/${id.split('-')[0].toLowerCase()}`;
    await mkdir(folder, { recursive: true });
    const path = `${folder}/${id}.png`;
    await writeFile(path, png);
    const url = redactUrl(view.url);
    session.status = 'capturing';
    session.browserOwnership = 'agent';
    session.captures.push({
      id, title, route: url.pathname + url.search, path,
      width: 5760, height: 3600, capturedAt: new Date().toISOString(),
      viewport: view, redaction: { method: 'temporary_dom_text_mask', count: maskedCount },
      ...metadata
    });
    session.captures.at(-1).viewport.url = url.origin + url.pathname + url.search;
    await writeFile(sessionPath, JSON.stringify(session, null, 2) + '\n');
    console.log({ captured: id, title, pixels: '5760x3600', maskedCount });
  } finally {
    await page.evaluate(restorePrivacyMasks);
  }
}
