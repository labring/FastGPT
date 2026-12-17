import {
  audioFileType,
  documentFileType,
  videoFileType
} from '@fastgpt/global/common/file/constants';
import {
  defaultFileExtensionTypes,
  type FileExtensionKeyType
} from '@fastgpt/global/core/app/constants';
import type { AppFileSelectConfigType } from '@fastgpt/global/core/app/type/config.schema';
import type { UploadConstraintsInput, UploadConstraints } from '../contracts/type';
import { createUploadExtensionRulesFromFileSelectConfig } from '../uploadPolicy/utils';
import {
  normalizeAllowedExtensions,
  normalizeFileExtension,
  parseAllowedExtensions
} from './extension';
import { createUploadPolicy } from '../uploadPolicy/service';
import type { UploadPolicy } from '../uploadPolicy/type';

const uploadConfigKeys: FileExtensionKeyType[] = [
  'canSelectFile',
  'canSelectImg',
  'canSelectVideo',
  'canSelectAudio',
  'canSelectCustomFileExtension'
];

export {
  normalizeAllowedExtensions,
  normalizeFileExtension,
  parseAllowedExtensions
} from './extension';

export const avatarAllowedExtensions = normalizeAllowedExtensions(['.jpg', '.jpeg', '.png']);
export const datasetAllowedExtensions = parseAllowedExtensions(documentFileType);
export const datasetAudioAllowedExtensions = parseAllowedExtensions(audioFileType);
export const datasetVideoAllowedExtensions = parseAllowedExtensions(videoFileType);

export const getAllowedExtensionsFromFileSelectConfig = (config?: AppFileSelectConfigType) => {
  if (!config) return [];

  const extensions = uploadConfigKeys.flatMap((key) => {
    if (!config[key]) return [];

    if (key === 'canSelectCustomFileExtension') {
      return config.customFileExtensionList || [];
    }

    return defaultFileExtensionTypes[key];
  });

  return normalizeAllowedExtensions(extensions);
};

export const getUploadExtensionRulesFromFileSelectConfig =
  createUploadExtensionRulesFromFileSelectConfig;

export const createUploadConstraints = ({
  filename,
  uploadConstraints,
  contentType,
  declaredExtension,
  declaredFilename,
  source,
  size
}: {
  filename: string;
  uploadConstraints?: UploadConstraintsInput;
  contentType?: string;
  declaredExtension?: string;
  declaredFilename?: string;
  source?: 'local-file' | 'remote-url' | 'server-generated';
  size?: number;
}): UploadPolicy => {
  return createUploadPolicy({
    hint: {
      filename,
      ...(contentType ? { contentType } : {}),
      ...(declaredExtension ? { declaredExtension } : {}),
      ...(declaredFilename ? { declaredFilename } : {}),
      ...(source ? { source } : {}),
      ...(size ? { size } : {})
    },
    uploadConstraints
  });
};
