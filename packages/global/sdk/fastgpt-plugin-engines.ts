import z from 'zod';

/** 插件对宿主运行环境的版本约束（当前仅启用 pluginServer，保留对象结构便于未来扩展） */
export const PluginEnginesSchema = z.object({
  pluginServer: z.string().trim().min(1).optional()
});

export type PluginEnginesType = z.infer<typeof PluginEnginesSchema>;

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
};

type ComparatorOp = '=' | '>' | '>=' | '<' | '<=';

type Comparator = {
  op: ComparatorOp;
  version: ParsedSemver;
};

const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const PARTIAL_VERSION_RE =
  /^[vV]?(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?)?)?$/;

const parsePrerelease = (raw: string | undefined): Array<string | number> => {
  if (!raw) return [];
  return raw.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
};

const parseStrictSemver = (raw: string): ParsedSemver | undefined => {
  const match = STRICT_SEMVER_RE.exec(raw);
  if (!match) return undefined;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: parsePrerelease(match[4])
  };
};

const formatSemver = (v: ParsedSemver): string => {
  const core = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length > 0 ? `${core}-${v.prerelease.join('.')}` : core;
};

const compareSemver = (a: ParsedSemver, b: ParsedSemver): number => {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const aPart = aPre[i];
    const bPart = bPre[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = typeof aPart === 'number';
    const bNum = typeof bPart === 'number';
    if (aNum && bNum) return aPart - bPart;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
};

const isWildcard = (part: string | undefined): boolean =>
  part === undefined || part === '*' || part === 'x' || part === 'X';

const parsePartialVersion = (
  raw: string
):
  | {
      major?: number;
      minor?: number;
      patch?: number;
      prerelease: Array<string | number>;
    }
  | undefined => {
  const match = PARTIAL_VERSION_RE.exec(raw);
  if (!match) return undefined;
  const [, majorRaw, minorRaw, patchRaw, preRaw] = match;
  const major = isWildcard(majorRaw) ? undefined : Number(majorRaw);
  const minor = isWildcard(minorRaw) ? undefined : Number(minorRaw);
  const patch = isWildcard(patchRaw) ? undefined : Number(patchRaw);
  if (major === undefined && (minor !== undefined || patch !== undefined)) return undefined;
  if (minor === undefined && patch !== undefined) return undefined;
  return { major, minor, patch, prerelease: parsePrerelease(preRaw) };
};

const makeVersion = (
  major: number,
  minor = 0,
  patch = 0,
  prerelease: Array<string | number> = []
): ParsedSemver => ({ major, minor, patch, prerelease });

const expandSingleToken = (token: string): Comparator[] | undefined => {
  if (token === '*' || token === 'x' || token === 'X') {
    return [{ op: '>=', version: makeVersion(0, 0, 0) }];
  }

  const opMatch = /^(>=|<=|>|<|=|\^|~)\s*(.+)$/.exec(token);
  const op = opMatch ? opMatch[1] : '=';
  const versionStr = opMatch ? opMatch[2].trim() : token;
  const partial = parsePartialVersion(versionStr);
  if (!partial) return undefined;

  const { major, minor, patch, prerelease } = partial;

  if (op === '^') {
    if (major === undefined) return [{ op: '>=', version: makeVersion(0, 0, 0) }];
    const lower = makeVersion(major, minor ?? 0, patch ?? 0, prerelease);
    let upper: ParsedSemver;
    if (major > 0) {
      upper = makeVersion(major + 1, 0, 0, [0]);
    } else if (minor !== undefined && minor > 0) {
      upper = makeVersion(0, minor + 1, 0, [0]);
    } else if (patch !== undefined) {
      upper = makeVersion(0, 0, patch + 1, [0]);
    } else if (minor !== undefined) {
      upper = makeVersion(0, 1, 0, [0]);
    } else {
      upper = makeVersion(1, 0, 0, [0]);
    }
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper }
    ];
  }

  if (op === '~') {
    if (major === undefined) return [{ op: '>=', version: makeVersion(0, 0, 0) }];
    const lower = makeVersion(major, minor ?? 0, patch ?? 0, prerelease);
    const upper =
      minor === undefined
        ? makeVersion(major + 1, 0, 0, [0])
        : makeVersion(major, minor + 1, 0, [0]);
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper }
    ];
  }

  if (major === undefined) {
    if (op === '>' || op === '<') return [{ op: '<', version: makeVersion(0, 0, 0) }];
    return [{ op: '>=', version: makeVersion(0, 0, 0) }];
  }

  if (minor === undefined) {
    if (op === '=' || op === '>=') {
      return op === '='
        ? [
            { op: '>=', version: makeVersion(major, 0, 0) },
            { op: '<', version: makeVersion(major + 1, 0, 0, [0]) }
          ]
        : [{ op: '>=', version: makeVersion(major, 0, 0) }];
    }
    if (op === '>') return [{ op: '>=', version: makeVersion(major + 1, 0, 0) }];
    if (op === '<=') return [{ op: '<', version: makeVersion(major + 1, 0, 0, [0]) }];
    return [{ op: '<', version: makeVersion(major, 0, 0, [0]) }];
  }

  if (patch === undefined) {
    if (op === '=') {
      return [
        { op: '>=', version: makeVersion(major, minor, 0) },
        { op: '<', version: makeVersion(major, minor + 1, 0, [0]) }
      ];
    }
    if (op === '>=') return [{ op: '>=', version: makeVersion(major, minor, 0) }];
    if (op === '>') return [{ op: '>=', version: makeVersion(major, minor + 1, 0) }];
    if (op === '<=') return [{ op: '<', version: makeVersion(major, minor + 1, 0, [0]) }];
    return [{ op: '<', version: makeVersion(major, minor, 0, [0]) }];
  }

  return [
    {
      op: op as ComparatorOp,
      version: makeVersion(major, minor, patch, prerelease)
    }
  ];
};

const parseComparatorSet = (
  rawSet: string
): { comparators: Comparator[]; hasExplicitPrerelease: boolean } | undefined => {
  const trimmed = rawSet.trim();
  if (!trimmed) {
    return { comparators: [{ op: '>=', version: makeVersion(0, 0, 0) }], hasExplicitPrerelease: false };
  }

  // 处理连字符范围：a - b
  const hyphenMatch = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphenMatch) {
    const [, fromRaw, toRaw] = hyphenMatch;
    const fromPart = parsePartialVersion(fromRaw);
    const toPart = parsePartialVersion(toRaw);
    if (!fromPart || !toPart || fromPart.major === undefined || toPart.major === undefined) {
      return undefined;
    }
    const lower: Comparator = {
      op: '>=',
      version: makeVersion(fromPart.major, fromPart.minor ?? 0, fromPart.patch ?? 0, fromPart.prerelease)
    };
    let upper: Comparator;
    if (toPart.minor === undefined) {
      upper = { op: '<', version: makeVersion(toPart.major + 1, 0, 0, [0]) };
    } else if (toPart.patch === undefined) {
      upper = { op: '<', version: makeVersion(toPart.major, toPart.minor + 1, 0, [0]) };
    } else {
      upper = {
        op: '<=',
        version: makeVersion(toPart.major, toPart.minor, toPart.patch, toPart.prerelease)
      };
    }
    return {
      comparators: [lower, upper],
      hasExplicitPrerelease: fromPart.prerelease.length > 0 || toPart.prerelease.length > 0
    };
  }

  // 合并运算符与版本号之间的空格（如 ">= 1.4.0"）
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;

  const comparators: Comparator[] = [];
  let hasExplicitPrerelease = false;
  for (const token of tokens) {
    const expanded = expandSingleToken(token);
    if (!expanded) return undefined;
    // 检测原始 token 是否显式声明了 prerelease（排除 ^/~ 自动生成的 upper bound [0]）
    const versionPart = token.replace(/^(>=|<=|>|<|=|\^|~)/, '');
    const partial = parsePartialVersion(versionPart);
    if (partial && partial.prerelease.length > 0) {
      hasExplicitPrerelease = true;
    }
    comparators.push(...expanded);
  }

  return { comparators, hasExplicitPrerelease };
};

const parseRangeSets = (
  range: string
): Array<{ comparators: Comparator[]; hasExplicitPrerelease: boolean }> | undefined => {
  const trimmed = range.trim();
  if (!trimmed) return undefined;

  const parts = trimmed.split('||');
  const sets: Array<{ comparators: Comparator[]; hasExplicitPrerelease: boolean }> = [];
  for (const part of parts) {
    const parsed = parseComparatorSet(part);
    if (!parsed) return undefined;
    sets.push(parsed);
  }
  return sets;
};

const matchesComparator = (version: ParsedSemver, comp: Comparator): boolean => {
  const diff = compareSemver(version, comp.version);
  switch (comp.op) {
    case '=':
      return diff === 0;
    case '>':
      return diff > 0;
    case '>=':
      return diff >= 0;
    case '<':
      return diff < 0;
    case '<=':
      return diff <= 0;
  }
};

const satisfiesSet = ({
  version,
  comparators,
  includePrerelease
}: {
  version: ParsedSemver;
  comparators: Comparator[];
  includePrerelease: boolean;
}): boolean => {
  if (!comparators.every((comp) => matchesComparator(version, comp))) {
    return false;
  }

  if (version.prerelease.length > 0 && !includePrerelease) {
    // 标准 semver 行为：prerelease 仅当同 tuple 在 comparator 中出现 prerelease 时命中
    return comparators.some(
      (comp) =>
        comp.version.prerelease.length > 0 &&
        comp.version.major === version.major &&
        comp.version.minor === version.minor &&
        comp.version.patch === version.patch
    );
  }

  return true;
};

/**
 * 规范化 fastgpt-plugin 服务版本号（去除首尾空白及单个前导 v/V），非法返回 undefined。
 * 与 fastgpt-plugin `plugin-engines.vo.ts` 保持完全一致语义。
 */
export const normalizePluginServerVersion = (raw: string | undefined): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const stripped = trimmed.replace(/^[vV](?=\d)/, '');
  const parsed = parseStrictSemver(stripped);
  return parsed ? formatSemver(parsed) : undefined;
};

/** 校验插件声明的 pluginServer SemVer Range 是否合法 */
export const isValidPluginServerVersionRange = (range: string): boolean => {
  if (typeof range !== 'string') return false;
  return Boolean(parseRangeSets(range));
};

/**
 * 判断指定 plugin-server 版本是否满足插件声明的 SemVer Range：
 * - range 为空：存量插件全兼容，返回 true；
 * - range 非法或 serverVersion 非法：fail-closed 返回 false；
 * - range 显式包含 prerelease 标识（如 >=1.4.0-beta.2）：按 includePrerelease: true 严格匹配；
 * - 否则若当前服务版本含 prerelease（如 1.4.0-beta1）：放宽至同 major.minor.patch 核心版本匹配。
 */
export const isPluginServerVersionCompatible = ({
  serverVersion,
  range
}: {
  serverVersion: string | undefined;
  range: string | undefined;
}): boolean => {
  const trimmedRange = range?.trim();
  if (!trimmedRange) {
    return true;
  }

  const normalizedVersion = normalizePluginServerVersion(serverVersion);
  if (!normalizedVersion) {
    return false;
  }

  const parsedSets = parseRangeSets(trimmedRange);
  if (!parsedSets) {
    return false;
  }

  const parsedVersion = parseStrictSemver(normalizedVersion);
  if (!parsedVersion) {
    return false;
  }

  const hasExplicitPrerelease = parsedSets.some((set) => set.hasExplicitPrerelease);
  if (hasExplicitPrerelease) {
    return parsedSets.some((set) =>
      satisfiesSet({
        version: parsedVersion,
        comparators: set.comparators,
        includePrerelease: true
      })
    );
  }

  if (
    parsedSets.some((set) =>
      satisfiesSet({
        version: parsedVersion,
        comparators: set.comparators,
        includePrerelease: false
      })
    )
  ) {
    return true;
  }

  if (parsedVersion.prerelease.length > 0) {
    const coreVersion = makeVersion(parsedVersion.major, parsedVersion.minor, parsedVersion.patch);
    return parsedSets.some((set) =>
      satisfiesSet({
        version: coreVersion,
        comparators: set.comparators,
        includePrerelease: false
      })
    );
  }

  return false;
};
