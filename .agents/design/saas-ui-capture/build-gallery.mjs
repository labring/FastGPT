import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import assert from 'node:assert/strict';
import { outputDirectory } from './capture.mjs';

const sessionPath = `${outputDirectory}/session.json`;
const session = JSON.parse(await readFile(sessionPath, 'utf8'));
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
assert.equal(escape('<img "x">'), '&lt;img &quot;x&quot;&gt;');

const hashes = new Map();
const captureIds = new Set(session.captures.map((item) => item.id));
const cards = [];
const csv = [['id', 'title', 'route', 'file', 'pixels', 'sha256', 'duplicate_of', 'review', 'source_ref', 'document_ref', 'steps', 'role', 'permission', 'prerequisites', 'expected_state', 'consumed_points', 'status', 'blocker_reason', 'superseded_by', 'metadata_status']];
for (const item of session.captures) {
  const png = await readFile(item.path);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', item.id);
  assert.equal(png.readUInt32BE(16), item.width, item.id);
  assert.equal(png.readUInt32BE(20), item.height, item.id);
  item.sha256 = createHash('sha256').update(png).digest('hex');
  item.duplicateOf = hashes.get(item.sha256) || '';
  if (!item.duplicateOf) hashes.set(item.sha256, item.id);
  const path = relative(outputDirectory, item.path);
  assert.ok(!path.startsWith('..'), item.id);
  const review = item.review || 'pending_visual_review';
  const status = item.coverage_status || item.status || 'captured_pending_review';
  assert.ok(!item.supersededBy || captureIds.has(item.supersededBy), item.id);
  csv.push([item.id, item.title, item.route, path, `${item.width}x${item.height}`,
    item.sha256, item.duplicateOf, review, item.source_ref || '', item.document_ref || '',
    JSON.stringify(item.steps || []), item.role || 'unrecorded', item.permission || 'unrecorded',
    item.prerequisites || 'unrecorded', item.expected_state || 'unrecorded', item.consumed_points ?? 'unrecorded',
    status, item.blocker_reason || '', item.supersededBy || '', item.metadata_status || 'partial_historical']);
  cards.push(`<article id="${escape(item.id)}" data-search="${escape(`${item.id} ${item.title} ${item.route} ${status} ${review}`)}">
<a href="${escape(path)}" target="_blank" rel="noopener"><img loading="lazy" src="${escape(path)}" alt="${escape(item.title)}"></a>
<h2>${escape(item.id)} · ${escape(item.title)}</h2><p>${escape(item.route)}</p>
<p>状态：${escape(status)}<br>复核：${escape(review)}${item.blocker_reason ? `<br>受阻原因：${escape(item.blocker_reason)}` : ''}${item.supersededBy ? `<br>替代截图：<a href="#${escape(item.supersededBy)}">${escape(item.supersededBy)}</a>` : ''}</p>
<details><summary>复现与证据</summary><p>角色：${escape(item.role || '未记录')}<br>权限：${escape(item.permission || '未记录')}<br>前置条件：${escape(item.prerequisites || '未记录')}<br>步骤：${escape((item.steps || []).join(' → ') || '未记录')}<br>目标状态：${escape(item.expected_state || '未记录')}<br>源码：${escape(item.source_ref || '未关联')}<br>文档：${escape(item.document_ref || '未关联')}<br>积分：${escape(item.consumed_points ?? '单图未记录，参见 session.json 累计费用')}<br>元数据：${escape(item.metadata_status || 'partial_historical')}</p></details>
<small>${item.width} × ${item.height} PNG · ${escape(item.capturedAt)}${item.duplicateOf ? ` · 重复证据 ${escape(item.duplicateOf)}` : ''}</small></article>`);
}
assert.equal(new Set(session.captures.map((item) => item.id)).size, session.captures.length);
for (const [index, item] of session.captures.entries()) {
  assert.ok(cards[index].includes(escape(item.coverage_status || item.status || 'captured_pending_review')));
  assert.ok(cards[index].includes(escape(item.review || 'pending_visual_review')));
  assert.ok(!item.supersededBy || cards[index].includes(`href="#${escape(item.supersededBy)}"`));
}
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>FastGPT SaaS 界面采集图册</title>
<style>body{margin:0;background:#f5f7fb;color:#182238;font:15px system-ui}header{padding:24px 32px;background:white;position:sticky;top:0;border-bottom:1px solid #ddd}h1{font-size:24px;margin:0 0 8px}input{padding:12px;width:min(600px,85%);border:1px solid #bbb;border-radius:8px}main{padding:24px;display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:20px}article{background:white;border:1px solid #ddd;border-radius:10px;overflow:hidden}img{width:100%;display:block}h2{font-size:16px;margin:14px}summary{cursor:pointer;margin:14px}article p,small{margin:14px;display:block;overflow-wrap:anywhere;color:#647084}[hidden]{display:none}header p{color:#59677d}</style>
<header><h1>FastGPT SaaS 界面采集图册 · 已归档，含覆盖缺口</h1><p>已记录 ${session.captures.length} 张；已校验原图尺寸、文件引用与视觉复核记录。角色、套餐、外部依赖及特殊运行状态的覆盖缺口保留在矩阵中。点击图片打开原始无损 PNG。早期复现字段存在缺失，展开卡片可查看；完整线索状态见 <a href="coverage.csv">覆盖矩阵</a>，操作记录见 <a href="captures.csv">截图清单</a>。</p><input id="query" aria-label="搜索截图" placeholder="按模块、界面标题、编号或路由搜索"><span id="count"></span></header>
<main>${cards.join('\n')}</main><script>
const input = document.querySelector('#query');
const cards = [...document.querySelectorAll('article')];
input.addEventListener('input', () => {
  const query = input.value.toLowerCase().trim();
  for (const card of cards) card.hidden = !card.dataset.search.toLowerCase().includes(query);
  document.querySelector('#count').textContent = ' ' + cards.filter(card => !card.hidden).length + ' 张';
});
document.querySelector('main').addEventListener('click', (event) => {
  if (event.target.closest('a[href^="#"]')) {
    input.value = '';
    input.dispatchEvent(new Event('input'));
  }
});
</script></html>`;
await writeFile(`${outputDirectory}/index.html`, html);
await writeFile(`${outputDirectory}/captures.csv`, '\ufeff' + csv.map((row) =>
  row.map((value) => '"' + String(value).replaceAll('"', '""') + '"').join(',')
).join('\n') + '\n');
await writeFile(sessionPath, JSON.stringify(session, null, 2) + '\n');
console.log({ captures: session.captures.length, uniquePixels: hashes.size, gallery: `${outputDirectory}/index.html` });
