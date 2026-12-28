import { describe, expect, it } from 'vitest';
import {
  asRedisLogicalKey,
  createChildRedisScanPattern,
  createRedisLogicalKey,
  FASTGPT_REDIS_PREFIX,
  toLogicalRedisKey,
  toPhysicalRedisKey
} from '@fastgpt/dal/redis/runtime';

describe('Redis keyspace', () => {
  it('builds versioned logical keys and encodes segments', () => {
    const key = createRedisLogicalKey({
      namespace: 'chat:resume',
      version: 2,
      segments: ['team/1', 'chat:2', "a*b!c(d)'e", 0]
    });

    expect(key).toBe('chat:resume:v2:team%2F1:chat%3A2:a%2Ab%21c%28d%29%27e:0');
    expect(toPhysicalRedisKey(key)).toBe(`${FASTGPT_REDIS_PREFIX}${key}`);
    expect(createRedisLogicalKey({ namespace: 'cache' })).toBe('cache');
  });

  it('preserves legacy logical keys and only strips a leading physical prefix', () => {
    const logical = asRedisLogicalKey('session:user:fastgpt:value');
    const physical = toPhysicalRedisKey(logical);

    expect(toLogicalRedisKey(physical)).toBe(logical);
    expect(toLogicalRedisKey(`${FASTGPT_REDIS_PREFIX}session:fastgpt:value`)).toBe(
      'session:fastgpt:value'
    );
  });

  it('builds child scan patterns in the physical keyspace', () => {
    expect(createChildRedisScanPattern('VERSION_KEY:model')).toBe('fastgpt:VERSION_KEY:model:*');
    expect(createChildRedisScanPattern('VERSION_KEY:a*b?[c]\\d')).toBe(
      'fastgpt:VERSION_KEY:a\\*b\\?\\[c\\]\\\\d:*'
    );
  });

  it('builds Redis Cluster hash-tag keys with encoded tag segments and safe outer braces', () => {
    const key = createRedisLogicalKey({
      namespace: 'member-write-fence',
      hashTagSegments: ['team:{1}', 'tmb/2*']
    });

    expect(key).toBe('member-write-fence:{team%3A%7B1%7D:tmb%2F2%2A}');
    expect(toPhysicalRedisKey(key)).toBe(
      `${FASTGPT_REDIS_PREFIX}member-write-fence:{team%3A%7B1%7D:tmb%2F2%2A}`
    );
    expect(
      createRedisLogicalKey({
        namespace: 'member-write-fence',
        version: 2,
        hashTagSegments: ['team1', 'tmb1'],
        segments: ['extra']
      })
    ).toBe('member-write-fence:v2:{team1:tmb1}:extra');
  });

  it.each([
    () => createRedisLogicalKey({ namespace: '' }),
    () => createRedisLogicalKey({ namespace: 'chat space' }),
    () => createRedisLogicalKey({ namespace: 'chat', version: 0 }),
    () => createRedisLogicalKey({ namespace: 'chat', version: 1.2 }),
    () => createRedisLogicalKey({ namespace: 'chat', segments: [''] }),
    () => createRedisLogicalKey({ namespace: 'chat', hashTagSegments: [] }),
    () => createRedisLogicalKey({ namespace: 'chat', hashTagSegments: ['ok', ''] }),
    () => toPhysicalRedisKey(''),
    () => toPhysicalRedisKey('fastgpt:already-physical'),
    () => toLogicalRedisKey('other:key')
  ])('rejects unsafe key input', (createKey) => {
    expect(createKey).toThrow();
  });
});
