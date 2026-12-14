import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { S3_TTL_BATCH_KEYS_CHUNK_SIZE } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { z } from 'zod';
import { getLogger, LogCategories } from '../../../logger';

const logger = getLogger(LogCategories.INFRA.S3);

/** 同一次删除的清单和提交后投递数据共用临时目录。文件名只含内部序号，不使用对象路径。 */
export class ChatDeletionBuffer {
  private dir?: Promise<string>;
  private nextId = 0;
  private remaining = S3_TTL_BATCH_KEYS_CHUNK_SIZE;

  /** 顺序追加、可重复读取。超出批次预算后按页落盘，事务重试不会重新列举 S3。 */
  pages<T>(schema: z.ZodType<T>) {
    const id = this.nextId++;
    const memory: T[] = [];
    let spilled = 0;
    const pagePath = async (index: number) => {
      this.dir ??= fs.mkdtemp(join(tmpdir(), 'fastgpt-chat-delete-'));
      return join(await this.dir, `${id}-${index}`);
    };
    return {
      append: async (page: T, keyCount: number) => {
        if (!spilled && keyCount <= this.remaining) {
          this.remaining -= keyCount;
          memory.push(page);
        } else {
          await fs.writeFile(await pagePath(spilled++), serialize(page), { mode: 0o600 });
        }
      },
      async *[Symbol.asyncIterator]() {
        yield* memory;
        for (let i = 0; i < spilled; i++) {
          yield schema.parse(deserialize(await fs.readFile(await pagePath(i))));
        }
      }
    };
  }

  async close() {
    // 建目录失败已由清单读写抛出。释放临时目录不能覆盖事务结果。
    const dir = await this.dir?.catch(() => undefined);
    if (!dir) return;
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch (error) {
      logger.warn('Failed to remove temporary chat deletion directory', { error });
    }
  }
}
