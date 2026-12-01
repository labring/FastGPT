import type { DbSession } from '@fastgpt/dal/db/types';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import path from 'path';
import { type ClientSession } from '../../../common/mongo';
import { serviceEnv } from '../../../env';
import { bridgeClientSessionToDbSession } from '../../mongo/sessionRun';
import { getS3AvatarSource } from '../../s3/sources/avatar';
import { isS3ObjectKey } from '../../s3/utils';
import { imageService } from './service';

const imageRouteBase = serviceEnv.NEXT_PUBLIC_BASE_URL;

export const copyAvatarImage = async ({
  teamId,
  imageUrl,
  temporary,
  session,
  tx
}: {
  teamId: string;
  imageUrl: string;
  temporary: boolean;
  session?: ClientSession;
  tx?: DbSession;
}) => {
  if (!imageUrl) return;

  const avatarSource = getS3AvatarSource();
  if (isS3ObjectKey(imageUrl?.slice(avatarSource.prefix.length), 'avatar')) {
    const filename = (() => {
      const extname = path.extname(imageUrl);
      if (!extname) return getNanoid(6);
      return path.basename(imageUrl);
    })();
    const key = await getS3AvatarSource().copyAvatar({
      key: imageUrl,
      teamId,
      filename,
      temporary
    });
    return key;
  }

  const paths = imageUrl.split('/');
  const name = paths[paths.length - 1];
  const id = name.split('.')[0];

  if (id && isValidEntityId(id)) {
    const copied = await imageService.copyImage({
      id,
      teamId,
      tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
    });
    if (!copied) return imageUrl;
    return `${imageRouteBase}${imageBaseUrl}${copied.id}.${copied.mime?.split('/')[1]}`;
  }

  return imageUrl;
};

export const removeImageByPath = (imagePath?: string, session?: ClientSession) => {
  if (!imagePath) return;

  const paths = imagePath.split('/');
  const name = paths[paths.length - 1];

  if (!name) return;

  const id = name.split('.')[0];
  if (!id) return;

  if (isValidEntityId(id)) {
    return imageService.deleteImageById({
      id,
      tx: bridgeClientSessionToDbSession(session, 'main')
    });
  } else if (isS3ObjectKey(imagePath?.slice(getS3AvatarSource().prefix.length), 'avatar')) {
    return getS3AvatarSource().deleteAvatar(imagePath, session);
  }
};

export async function readMongoImg({ id, tx }: { id: string; tx?: DbSession }) {
  return imageService.readImage({ id, tx });
}

export async function delImgByRelatedId({
  teamId,
  relateIds,
  session,
  tx
}: {
  teamId: string;
  relateIds: string[];
  session?: ClientSession;
  tx?: DbSession;
}): Promise<number | undefined> {
  if (relateIds.length === 0) return;

  return imageService.deleteImagesByRelatedIds({
    teamId,
    relatedIds: relateIds,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
}
