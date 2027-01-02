import { parseI18nString } from '../../common/i18n/utils';
import type { PluginInstallFailureType } from '../../sdk/fastgpt-plugin';

type ParsedPluginSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const PLUGIN_SEMVER_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const parsePluginSemver = (version: string): ParsedPluginSemver | undefined => {
  const match = PLUGIN_SEMVER_REGEX.exec(version.trim());
  if (!match) return undefined;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  };
};

const comparePluginPrereleaseIdentifiers = (a: string[], b: string[]): number => {
  if (a.length === 0 && b.length === 0) return 0;
  // 按 SemVer 规范，正式版优先级高于同主次补丁号的预发布版
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const idA = a[i];
    const idB = b[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const isNumericA = /^\d+$/.test(idA);
    const isNumericB = /^\d+$/.test(idB);
    if (isNumericA && isNumericB) {
      return Number(idA) - Number(idB);
    }
    if (isNumericA !== isNumericB) {
      return isNumericA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }

  return 0;
};

/**
 * 比较两个插件语义化版本号；任一非标准 SemVer 时返回 `undefined`，由调用方回退到字符串对比。
 */
export const comparePluginVersion = (versionA: string, versionB: string): number | undefined => {
  const parsedA = parsePluginSemver(versionA);
  const parsedB = parsePluginSemver(versionB);
  if (!parsedA || !parsedB) return undefined;

  if (parsedA.major !== parsedB.major) return parsedA.major - parsedB.major;
  if (parsedA.minor !== parsedB.minor) return parsedA.minor - parsedB.minor;
  if (parsedA.patch !== parsedB.patch) return parsedA.patch - parsedB.patch;

  return comparePluginPrereleaseIdentifiers(parsedA.prerelease, parsedB.prerelease);
};

/**
 * 判断市场插件相对已安装版本是否存在更新：
 * - 已安装版本不兼容当前插件服务且市场存在可用版本时返回 true（更新时由插件服务自动清理旧不兼容版本）；
 * - 市场版本高于已安装版本时返回 true；
 * - 已安装版本兼容且高于市场版本时不提示降级更新；
 * - 同版本时通过双方非空 `etag` 识别同版本包内容替换。
 */
export const hasMarketplaceToolUpdate = ({
  installedVersion,
  installedEtag,
  installedCompatible,
  marketplaceVersion,
  marketplaceEtag
}: {
  installedVersion?: string;
  installedEtag?: string;
  installedCompatible?: boolean;
  marketplaceVersion?: string;
  marketplaceEtag?: string;
}) => {
  const hasDifferentEtag = Boolean(
    marketplaceEtag && installedEtag && installedEtag !== marketplaceEtag
  );

  if (!marketplaceVersion) {
    return hasDifferentEtag;
  }
  if (!installedVersion) {
    return true;
  }

  if (installedCompatible === false) {
    return installedVersion !== marketplaceVersion || hasDifferentEtag;
  }

  const versionDiff = comparePluginVersion(marketplaceVersion, installedVersion);
  if (versionDiff !== undefined) {
    if (versionDiff > 0) return true;
    if (versionDiff < 0) return false;
    return hasDifferentEtag;
  }

  if (installedVersion !== marketplaceVersion) return true;
  return hasDifferentEtag;
};

/**
 * 将插件安装失败明细中的多语言原因去重拼接为可读文案；无有效失败原因时返回 `undefined`。
 */
export const formatPluginInstallFailureReasons = ({
  failed,
  lang
}: {
  failed?: PluginInstallFailureType[];
  lang?: string;
}): string | undefined => {
  if (!failed || failed.length === 0) return undefined;

  const reasons = Array.from(
    new Set(failed.map((item) => parseI18nString(item.reason, lang).trim()).filter(Boolean))
  );

  return reasons.length > 0 ? reasons.join('; ') : undefined;
};
