import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import type { ClientSession } from '@fastgpt/service/common/mongo';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import {
  getCurrentSiteAvatarKeys,
  toSiteAvatarKey
} from '@fastgpt/service/common/s3/siteAvatarReferences';

type SiteAvatarFields = {
  favicon?: string;
  navbarItems?: { avatar?: string }[];
  sso?: { icon?: string };
};

/**
 * 维护系统配置图片生命周期（site.favicon、site.navbarItems 与 auth.sso.icon）。
 * 先按全部引用去重：新图取消临时 TTL，失去引用的旧图写延迟删除 TTL。
 * 删除前在同一 session 内读取最新系统配置（含同事务尚未提交的写入与其他域引用），
 * 避免跨 domain 共用图片时被误删；传入事务 session 时与配置写入原子提交或回滚。
 * 仅处理本服务上传的 avatar/ 图片，外部 URL 与内置图标不参与清理。
 */
export const syncSiteAvatarLifecycle = async ({
  previous,
  next,
  session
}: {
  previous: SiteAvatarFields;
  next: SiteAvatarFields;
  session?: ClientSession;
}) => {
  const source = getS3AvatarSource();
  const getRefs = (fields: SiteAvatarFields) =>
    new Set(
      [
        fields.favicon,
        ...(fields.navbarItems ?? []).map((item) => item.avatar),
        fields.sso?.icon
      ].filter((avatar): avatar is string => avatar?.startsWith(`${imageBaseUrl}avatar/`) === true)
    );
  const previousRefs = getRefs(previous);
  const nextRefs = getRefs(next);

  // 先确认新图保留，再处理本次快照中失去引用的旧图。
  for (const avatar of nextRefs) {
    if (!previousRefs.has(avatar)) await source.refreshAvatar(avatar, undefined, session);
  }

  const removedRefs = [...previousRefs].filter((avatar) => !nextRefs.has(avatar));
  if (removedRefs.length === 0) return;

  // 以同一事务内的最新配置为准：跨 site / auth 共用同一张图片时，另一域仍引用则跳过删除。
  const currentRefs = await getCurrentSiteAvatarKeys(session);
  if (!currentRefs) {
    throw new Error('Cannot verify current site avatars before scheduling deletion');
  }
  for (const avatar of removedRefs) {
    if (!currentRefs.has(toSiteAvatarKey(avatar))) {
      await source.scheduleAvatarDeletion({ avatar, session });
    }
  }
};
