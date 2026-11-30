import { injectRepo } from '@fastgpt/dal/db/container';
import { TTSBufferRepoToken } from '@fastgpt/dal/db/repos/ttsBuffer/repo';
import {
  DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
  TTS_BUFFER_TTL_MS,
  type TTSBufferDomainDTO,
  type TTSBufferRepository
} from '@fastgpt/dal/db/repos/ttsBuffer/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type TTSBufferServiceDeps = {
  ttsBufferRepo?: TTSBufferRepository;
  now?: () => Date;
  ttlMs?: number;
};

/** 构造 TTS 音频缓存查询键（保持与存量 `buffer_tts` 字段格式 100% 兼容）。 */
export const buildTTSBufferCacheKey = ({
  model,
  voice,
  text,
  speed
}: {
  model: string;
  voice: string;
  text: string;
  speed?: number;
}): { bufferId: string; text: string } => ({
  bufferId: `${model}-${voice}`,
  text: JSON.stringify({ text, speed })
});

/** TTS 音频缓存领域服务，封装 24h 内联 TTL 过滤读写并通过构造函数注入仓储。 */
export class TTSBufferService {
  private readonly ttsBufferRepo: TTSBufferRepository;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(deps: TTSBufferServiceDeps = {}) {
    this.ttsBufferRepo = deps.ttsBufferRepo ?? injectRepo(TTSBufferRepoToken);
    this.now = deps.now ?? (() => new Date());
    this.ttlMs = deps.ttlMs ?? TTS_BUFFER_TTL_MS;
  }

  /** 读取尚未过期的缓存音频（读路径按 `createTime > now - ttlMs` 内联过滤过期记录）。 */
  async getAudioBuffer({
    bufferId,
    text,
    tx
  }: {
    bufferId: string;
    text: string;
    tx?: DbSession;
  }): Promise<Buffer | null> {
    const minCreateTime = new Date(this.now().getTime() - this.ttlMs);
    const matched = await this.ttsBufferRepo.findAudioByKey({
      bufferId,
      text,
      minCreateTime,
      tx
    });
    return matched?.buffer ?? null;
  }

  /** 写入 TTS 音频缓存记录（默认使用当前时钟作为 `createTime`）。 */
  async saveAudioBuffer({
    bufferId,
    text,
    buffer,
    createTime,
    tx
  }: {
    bufferId: string;
    text: string;
    buffer: Buffer | Uint8Array;
    createTime?: Date;
    tx?: DbSession;
  }): Promise<TTSBufferDomainDTO> {
    return this.ttsBufferRepo.create({
      data: {
        bufferId,
        text,
        buffer,
        createTime: createTime ?? this.now()
      },
      tx
    });
  }

  /** 删除超过保留窗口的过期缓存记录（供 Phase 2 定时物理回收复用；省略 `limit` 时默认按 `DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT` 分批清理）。 */
  async deleteExpiredBuffers({
    before,
    limit = DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    const cutoff = before ?? new Date(this.now().getTime() - this.ttlMs);
    return this.ttsBufferRepo.deleteExpiredBefore({
      before: cutoff,
      limit,
      tx
    });
  }
}

export const ttsBufferService = new TTSBufferService();
