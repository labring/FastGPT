import type { DbSession } from '@fastgpt/dal/db/types';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';

type SiteAvatarFields = {
  favicon?: string;
  navbarItems?: { avatar?: string }[];
  sso?: { icon?: string };
};

/**
 * 维护系统配置图片生命周期（site.favicon、site.navbarItems 与 auth.sso.icon）。
 * 先按本次更新域的全部引用去重：新图取消临时 TTL，本域失去引用的旧图统一写入 24 小时候选延迟删除 TTL。
 * 不在事务快照中按另一域的引用跳过登记（避免 site 与 auth 并发移除同一共享图时双方都跳过导致永久孤儿）；
 * 真正物理删除前由 TTL 清理任务与删除队列再次核对最新全量站点配置，仍被任一域引用时自动取消删除并清除 TTL。
 * 仅处理本服务上传的 avatar/ 图片，外部 URL 与内置图标不参与清理。
 */
export const syncSiteAvatarLifecycle = async ({
  previous,
  next,
  tx
}: {
  previous: SiteAvatarFields;
  next: SiteAvatarFields;
  tx?: DbSession;
}) => {
  const source = getS3AvatarSource();
  const session = bridgeDbSessionToClientSession(tx, 'main');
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

  // 先确认新图保留，再为本次失去引用的旧图写入 24h 候选延迟删除 TTL。
  for (const avatar of nextRefs) {
    if (!previousRefs.has(avatar)) await source.refreshAvatar(avatar, undefined, session);
  }

  const removedRefs = [...previousRefs].filter((avatar) => !nextRefs.has(avatar));
  for (const avatar of removedRefs) {
    await source.scheduleAvatarDeletion({ avatar, tx });
  }
};
