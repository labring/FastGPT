import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const computePct = (covered, total) => (total === 0 ? 100 : Number(((covered / total) * 100).toFixed(2)));

const mergeFileCoverage = (target, incoming) => {
  for (const [id, count] of Object.entries(incoming.s ?? {})) {
    target.s[id] = (target.s[id] ?? 0) + Number(count);
  }
  for (const [id, count] of Object.entries(incoming.f ?? {})) {
    target.f[id] = (target.f[id] ?? 0) + Number(count);
  }
  for (const [id, counts] of Object.entries(incoming.b ?? {})) {
    const existing = target.b[id] ?? [];
    target.b[id] = counts.map((value, idx) => (existing[idx] ?? 0) + Number(value));
  }
};

/**
 * 合并同一包多份分片产出的 Istanbul `coverage-final.json`，输出与 `coverage-summary.json` 同构的 `total` 汇总。
 * 当仅有单份 `coverage-summary.json`（且预期分片数 <= 1）时直接读取返回，避免不必要计算。
 * 若声明 `expectedShards > 1` 但实际 `coverage-final.json` 份数不足，直接返回 `null` 拒绝输出残缺百分比。
 *
 * @param {string[]} artifactDirs
 * @param {{ expectedShards?: number }} [options]
 */
export const summarizePackageCoverage = (artifactDirs, { expectedShards = 1 } = {}) => {
  const expectedCount = Number.isInteger(expectedShards) && expectedShards > 1 ? expectedShards : 1;
  const existingDirs = artifactDirs.filter((dir) => existsSync(dir));
  if (existingDirs.length === 0) return null;

  const finalFiles = existingDirs
    .map((dir) => path.join(dir, 'coverage-final.json'))
    .filter((filePath) => existsSync(filePath));

  if (expectedCount > 1 && finalFiles.length < expectedCount) {
    return null;
  }

  // 单分片目录或不含 coverage-final.json（如 workflow-core / cli 只上传 summary）时直接读 summary。
  if (expectedCount === 1 && finalFiles.length <= 1) {
    for (const dir of existingDirs) {
      const summaryPath = path.join(dir, 'coverage-summary.json');
      if (existsSync(summaryPath)) {
        const parsed = JSON.parse(readFileSync(summaryPath, 'utf8'));
        return parsed.total ?? null;
      }
    }
    if (finalFiles.length === 0) return null;
  }

  /** @type {Map<string, { statementMap: Record<string, { start?: { line?: number } }>; s: Record<string, number>; f: Record<string, number>; b: Record<string, number[]> }>} */
  const mergedFiles = new Map();
  for (const filePath of finalFiles) {
    const map = JSON.parse(readFileSync(filePath, 'utf8'));
    for (const [sourceFile, entry] of Object.entries(map)) {
      const existing = mergedFiles.get(sourceFile);
      if (!existing) {
        mergedFiles.set(sourceFile, {
          statementMap: entry.statementMap ?? {},
          s: { ...(entry.s ?? {}) },
          f: { ...(entry.f ?? {}) },
          b: Object.fromEntries(
            Object.entries(entry.b ?? {}).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []])
          )
        });
      } else {
        mergeFileCoverage(existing, entry);
      }
    }
  }

  let sTotal = 0;
  let sCovered = 0;
  let fTotal = 0;
  let fCovered = 0;
  let bTotal = 0;
  let bCovered = 0;
  let lTotal = 0;
  let lCovered = 0;

  for (const entry of mergedFiles.values()) {
    const lineHits = new Map();
    for (const [id, count] of Object.entries(entry.s)) {
      sTotal += 1;
      if (count > 0) sCovered += 1;
      const line = entry.statementMap?.[id]?.start?.line;
      if (typeof line === 'number') {
        lineHits.set(line, (lineHits.get(line) ?? 0) + count);
      }
    }
    for (const hits of lineHits.values()) {
      lTotal += 1;
      if (hits > 0) lCovered += 1;
    }
    for (const count of Object.values(entry.f)) {
      fTotal += 1;
      if (count > 0) fCovered += 1;
    }
    for (const counts of Object.values(entry.b)) {
      for (const count of counts) {
        bTotal += 1;
        if (count > 0) bCovered += 1;
      }
    }
  }

  return {
    statements: { total: sTotal, covered: sCovered, pct: computePct(sCovered, sTotal) },
    branches: { total: bTotal, covered: bCovered, pct: computePct(bCovered, bTotal) },
    functions: { total: fTotal, covered: fCovered, pct: computePct(fCovered, fTotal) },
    lines: { total: lTotal, covered: lCovered, pct: computePct(lCovered, lTotal) }
  };
};

/** 扫描 `coverageRoot` 下匹配 `baseName` 或 `${baseName}-<shard>` 的全部产物目录。 */
export const findPackageCoverageDirs = (coverageRoot, baseName) => {
  if (!existsSync(coverageRoot)) return [];
  const prefix = `${baseName}-`;
  return readdirSync(coverageRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (entry.name === baseName || entry.name.startsWith(prefix)))
    .map((entry) => path.join(coverageRoot, entry.name))
    .sort();
};

/**
 * 结合计划的预期分片数评估并汇总单个包的覆盖率产物：
 * - 多分片（`expectedShards > 1`）时逐一校验 `1..expectedShards` 的 `${baseName}-<n>/coverage-final.json` 是否齐备；
 *   任一预期分片缺失时返回 `status: 'incomplete'` 且 `total: null`，避免发布误导性的整包百分比；
 * - 单分片（`expectedShards <= 1`）时兼容直接读取单份 `coverage-summary.json` 或 `coverage-final.json`。
 *
 * @param {{ coverageRoot: string; baseName: string; expectedShards?: number }} options
 */
export const evaluatePackageCoverage = ({ coverageRoot, baseName, expectedShards = 1 }) => {
  const expectedCount = Number.isInteger(expectedShards) && expectedShards > 1 ? expectedShards : 1;

  if (expectedCount > 1) {
    const presentShards = [];
    const missingShards = [];
    const expectedDirs = [];

    for (let shard = 1; shard <= expectedCount; shard += 1) {
      const shardDir = path.join(coverageRoot, `${baseName}-${shard}`);
      const finalPath = path.join(shardDir, 'coverage-final.json');
      if (existsSync(finalPath)) {
        presentShards.push(shard);
        expectedDirs.push(shardDir);
      } else {
        missingShards.push(shard);
      }
    }

    if (missingShards.length > 0) {
      const anyMatchingDir = findPackageCoverageDirs(coverageRoot, baseName).length > 0;
      return {
        status: anyMatchingDir || presentShards.length > 0 ? 'incomplete' : 'missing',
        total: null,
        expectedShards: expectedCount,
        presentShards,
        missingShards
      };
    }

    const total = summarizePackageCoverage(expectedDirs, { expectedShards: expectedCount });
    return {
      status: total ? 'complete' : 'incomplete',
      total,
      expectedShards: expectedCount,
      presentShards,
      missingShards: []
    };
  }

  const dirs = findPackageCoverageDirs(coverageRoot, baseName);
  const total = summarizePackageCoverage(dirs, { expectedShards: 1 });
  return {
    status: total ? 'complete' : 'missing',
    total,
    expectedShards: 1,
    presentShards: total ? [1] : [],
    missingShards: []
  };
};
