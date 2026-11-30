import type {
  SandboxVolumeEnsureRequest,
  SandboxVolumeEnsureResponse,
  SandboxVolumeResizeResponse
} from '@fastgpt/global/core/ai/sandbox/volume';

export type IVolumeDriver = {
  exists(claimName: string, options?: { allowLegacyUnlabeled?: boolean }): Promise<boolean>;
  ensure(params: SandboxVolumeEnsureRequest): Promise<SandboxVolumeEnsureResponse>;
  resize?(claimName: string, storageSize: string): Promise<SandboxVolumeResizeResponse>;
  remove(claimName: string, options?: { allowLegacyUnlabeled?: boolean }): Promise<void>;
  list(): Promise<string[]>;
};
