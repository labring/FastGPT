import { describe, expect, it, vi } from 'vitest';
import { getMongoServerTime } from '@fastgpt/dal/db/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { PuzzleCaptchaService } from '@fastgpt/service/support/user/account/captcha/service';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { getDataId, verification } from '@fastgpt/service/support/tmpData/verification';
import { UserError } from '@fastgpt/global/common/error/utils';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { expireTmpDataByFilter, getTmpDataCollection } from '@test/utils/tmpDataFixture';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const createStubPersistedMaterial = () => ({
  _id: '507f1f77bcf86cd799439011',
  dataId: 'puzzle',
  expireAt: new Date(Date.now() + 60_000)
});

const makeService = (angle = 140) => {
  let now = Date.now();
  const service = new PuzzleCaptchaService({
    assertCreateFrequency: vi.fn(async () => undefined),
    assertConsumeFrequency: vi.fn(async () => undefined),
    render: vi.fn(async () => ({
      angle,
      captchaImage: 'background',
      mode: 'rotate' as const,
      width: 224,
      height: 224
    })),
    now: () => now
  });
  return {
    service,
    advance: (duration: number) => {
      now += duration;
    }
  };
};
const track = [0, 30, 65, 100, 140].map((x, i) => ({ x, y: i % 2, t: i * 150 }));

describe('PuzzleCaptchaService', () => {
  it('issues a scoped proof only after consuming a correct challenge', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    expect(challenge).not.toHaveProperty('angle');
    expect(challenge).not.toHaveProperty('scopeKey');
    advance(700);
    const proof = await service.verify({
      challengeId: challenge.challengeId,
      purpose: 'register',
      angle: 140,
      track
    });
    if (proof.status !== 'passed') throw new Error('Expected a valid proof');
    expect(proof.captcha).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      verification.get({ type: 'captcha', scene: 'register', key: 'a@example.com' })
    ).resolves.toEqual({ code: proof.captcha });
    await expect(
      verification.get({ type: 'captcha', scene: 'login', key: 'a@example.com' })
    ).resolves.toBeNull();
    await expect(
      service.verify({ challengeId: challenge.challengeId, purpose: 'register', angle: 140, track })
    ).resolves.toEqual({ status: 'refreshRequired' });
  });

  it('joins the caller transaction for create and verify, including rollback', async () => {
    const { service, advance } = makeService();
    let challengeId = '';
    await expect(
      mongoSessionRun(async (session) => {
        const challenge = await service.create(
          { username: 'a@example.com', purpose: 'register' },
          session
        );
        challengeId = challenge.challengeId;
        advance(700);
        expect(
          await service.verify({ challengeId, purpose: 'register', angle: 140, track }, session)
        ).toHaveProperty('captcha');
        throw new Error('business rollback');
      })
    ).rejects.toThrow('business rollback');
    expect(
      await verification.get({ type: 'puzzle', scene: 'register', key: challengeId })
    ).toBeNull();
    expect(
      await verification.get({ type: 'captcha', scene: 'register', key: 'a@example.com' })
    ).toBeNull();
  });

  it('rolls back image consumption when proof persistence fails, keeping the claimed attempt', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const upsert = vi
      .spyOn(verification, 'upsert')
      .mockRejectedValueOnce(new Error('storage failed'));
    try {
      await expect(
        service.verify({
          challengeId: challenge.challengeId,
          purpose: 'register',
          angle: 140,
          track
        })
      ).rejects.toThrow('storage failed');
      expect(
        await verification.get({ type: 'puzzle', scene: 'register', key: challenge.challengeId })
      ).toMatchObject({ attempts: 1 });
      expect(
        await verification.get({ type: 'captcha', scene: 'register', key: 'a@example.com' })
      ).toBeNull();
    } finally {
      upsert.mockRestore();
    }
  });

  it.each([
    ['wrong angle', { angle: 150, track: track.map((p, i) => (i === 4 ? { ...p, x: 150 } : p)) }],
    ['instant movement', { angle: 140, track: track.map((p) => ({ ...p, t: 0 })) }],
    [
      'forged endpoint',
      { angle: 140, track: track.map((p, i) => (i === 4 ? { ...p, x: 130 } : p)) }
    ],
    ['time travel', { angle: 140, track: track.map((p) => ({ ...p, t: p.t * 100 })) }]
  ])('uses exactly three attempts on %s', async (_, submission) => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const verify = () =>
      service.verify({ ...submission, challengeId: challenge.challengeId, purpose: 'register' });
    await expect(verify()).resolves.toEqual({ status: 'retry', remainingAttempts: 2 });
    await expect(verify()).resolves.toEqual({ status: 'retry', remainingAttempts: 1 });
    await expect(verify()).resolves.toEqual({ status: 'refreshRequired' });
    await expect(verify()).resolves.toEqual({ status: 'refreshRequired' });
    await expect(
      verification.get({ type: 'captcha', scene: 'register', key: 'a@example.com' })
    ).resolves.toBeNull();
  });

  it.each([
    { angle: 134, allowed: true },
    { angle: 146, allowed: true },
    { angle: 147, allowed: false }
  ])('applies the six-degree tolerance at $angle degrees', async ({ angle, allowed }) => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const result = service.verify({
      challengeId: challenge.challengeId,
      purpose: 'register',
      angle,
      track: track.map((point, index) => (index === 4 ? { ...point, x: angle } : point))
    });
    if (allowed) await expect(result).resolves.toHaveProperty('captcha');
    else await expect(result).resolves.toEqual({ status: 'retry', remainingAttempts: 2 });
  });

  it('compares angles across the full-turn boundary', async () => {
    const { service, advance } = makeService(359);
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    await expect(
      service.verify({
        challengeId: challenge.challengeId,
        purpose: 'register',
        angle: 1,
        track: track.map((point, index) => (index === 4 ? { ...point, x: 1 } : point))
      })
    ).resolves.toHaveProperty('captcha');
  });

  it('rejects wrong scenes without consuming the intended scene, and rejects expired challenges', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    await expect(
      service.verify({ challengeId: challenge.challengeId, purpose: 'login', angle: 140, track })
    ).resolves.toEqual({ status: 'refreshRequired' });
    await verification.upsert({
      type: 'puzzle',
      scene: 'register',
      key: challenge.challengeId,
      data: { attempts: 0, angle: 140, scopeKey: 'a@example.com', createdAt: Date.now() },
      ttlPreset: 'short'
    });
    await expireTmpDataByFilter();
    await expect(
      service.verify({ challengeId: challenge.challengeId, purpose: 'register', angle: 140, track })
    ).resolves.toEqual({ status: 'refreshRequired' });
  });

  it('returns expiresAt matching the MongoDB server-clock persisted expireAt under skewed app clock', async () => {
    const serverNow = await getMongoServerTime(connectionMongo);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(serverNow.getTime() - 40_000);
      const { service } = makeService();
      const challenge = await service.create({ username: 'skew@example.com', purpose: 'register' });
      const stored = await getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'register', type: 'puzzle', key: challenge.challengeId })
      });
      expect(challenge.expiresAt).toBe(stored!.expireAt.toISOString());
      expect(stored!.expireAt.getTime()).toBeGreaterThanOrEqual(serverNow.getTime() + 120_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects creation before rendering when the account is rate limited', async () => {
    const render = vi.fn();
    const service = new PuzzleCaptchaService({
      render,
      assertCreateFrequency: async () => {
        throw new Error('rate limited');
      }
    });
    await expect(
      service.create({ username: 'a@example.com', purpose: 'register' })
    ).rejects.toThrow('rate limited');
    expect(render).not.toHaveBeenCalled();
  });

  it('does not replace an existing challenge if an ID collides', async () => {
    const service = new PuzzleCaptchaService({
      assertCreateFrequency: async () => undefined,
      randomToken: () => 'a'.repeat(64)
    });
    await service.create({ username: 'a@example.com', purpose: 'register' });
    await expect(
      service.create({ username: 'other@example.com', purpose: 'register' })
    ).rejects.toThrow('Failed to allocate');
    expect(
      await verification.get({ type: 'puzzle', scene: 'register', key: 'a'.repeat(64) })
    ).toMatchObject({ scopeKey: 'a@example.com' });
  });

  it('allows only one concurrent verification to issue a proof', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({
      username: 'a@example.com',
      purpose: 'login',
      scopeKey: 'challenge-scoped-captcha'
    });
    advance(700);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        service.verify({ challengeId: challenge.challengeId, purpose: 'login', angle: 140, track })
      )
    );
    expect(results.filter((r) => r.status === 'passed')).toHaveLength(1);
    await expect(
      verification.get({ type: 'captcha', scene: 'login', key: 'a@example.com' })
    ).resolves.toBeNull();
    expect(
      await verification.get({
        type: 'captcha',
        scene: 'login',
        key: 'challenge-scoped-captcha'
      })
    ).not.toBeNull();
  });
});

describe('per-image retry budget', () => {
  it('allows success after two failures, and consumes the successful image', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const wrong = {
      challengeId: challenge.challengeId,
      purpose: 'register' as const,
      angle: 200,
      track: track.map((p, i) => (i === 4 ? { ...p, x: 200 } : p))
    };
    expect(await service.verify(wrong)).toEqual({ status: 'retry', remainingAttempts: 2 });
    expect(await service.verify(wrong)).toEqual({ status: 'retry', remainingAttempts: 1 });
    expect(await service.verify({ ...wrong, angle: 140, track })).toHaveProperty('captcha');
    expect(await service.verify({ ...wrong, angle: 140, track })).toEqual({
      status: 'refreshRequired'
    });
  });

  it('allocates a fresh three-attempt budget when a new image is requested', async () => {
    const { service, advance } = makeService();
    const first = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const submission = {
      challengeId: first.challengeId,
      purpose: 'register' as const,
      angle: 200,
      track: track.map((p, i) => (i === 4 ? { ...p, x: 200 } : p))
    };
    expect(await service.verify(submission)).toEqual({ status: 'retry', remainingAttempts: 2 });
    const second = await service.create({ username: 'a@example.com', purpose: 'register' });
    expect(second.challengeId).not.toBe(first.challengeId);
    advance(700);
    expect(await service.verify({ ...submission, challengeId: second.challengeId })).toEqual({
      status: 'retry',
      remainingAttempts: 2
    });
  });

  it('does not let concurrent incorrect requests exceed three attempts', async () => {
    const { service, advance } = makeService();
    const challenge = await service.create({ username: 'a@example.com', purpose: 'register' });
    advance(700);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        service.verify({
          challengeId: challenge.challengeId,
          purpose: 'register',
          angle: 200,
          track: track.map((p, i) => (i === 4 ? { ...p, x: 200 } : p))
        })
      )
    );
    expect(results.filter((r) => r.status === 'retry')).toHaveLength(2);
    expect(results.filter((r) => r.status === 'refreshRequired')).toHaveLength(6);
    expect(
      await verification.get({ type: 'puzzle', scene: 'register', key: challenge.challengeId })
    ).toBeNull();
    expect(
      await verification.get({ type: 'captcha', scene: 'register', key: 'a@example.com' })
    ).toBeNull();
  });
});

describe('process-wide captcha rendering concurrency', () => {
  const rendered = {
    angle: 140,
    captchaImage: 'background',
    mode: 'rotate' as const,
    width: 448,
    height: 448
  };

  it.each(['success', 'failure'])(
    'shares ten slots across service instances and releases on %s',
    async (outcome) => {
      const waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
      let draining = false;
      let running = 0;
      let peak = 0;
      const failure = new Error('render failed');
      const render = vi.fn(async () => {
        running += 1;
        peak = Math.max(peak, running);
        try {
          if (!draining) {
            await new Promise<void>((resolve, reject) => waiting.push({ resolve, reject }));
          }
          return rendered;
        } finally {
          running -= 1;
        }
      });
      const persist = vi.fn(async () => createStubPersistedMaterial());
      const dependencies = {
        render,
        assertCreateFrequency: async () => undefined,
        materials: { ...verification, createIfInactive: persist }
      };
      const services = [
        new PuzzleCaptchaService(dependencies),
        new PuzzleCaptchaService(dependencies)
      ];
      const finished = Promise.allSettled(
        Array.from({ length: 25 }, (_, index) =>
          services[index % services.length].create({
            username: `user-${index}@example.com`,
            purpose: 'register'
          })
        )
      );

      try {
        await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(10));
        expect(running).toBe(10);
        expect(persist).not.toHaveBeenCalled();
        if (outcome === 'failure') waiting[0].reject(failure);
        else waiting[0].resolve();

        await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(11));
        expect(running).toBe(10);
        expect(peak).toBe(10);
      } finally {
        // 断言失败时也排空任务，避免进程共享的名额污染后续测试。
        draining = true;
        waiting.forEach(({ resolve }) => resolve());
        await finished;
      }

      const results = await finished;
      expect(results.filter(({ status }) => status === 'rejected')).toEqual(
        outcome === 'failure' ? [{ status: 'rejected', reason: failure }] : []
      );
      expect(render).toHaveBeenCalledTimes(25);
      expect(persist).toHaveBeenCalledTimes(outcome === 'failure' ? 24 : 25);
      expect(peak).toBe(10);
      expect(running).toBe(0);
    }
  );

  it('releases synchronous failures and does not hold slots while persisting materials', async () => {
    const failure = new Error('synchronous render failure');
    let first = true;
    let releaseRenders = () => {};
    const renders = new Promise<void>((resolve) => {
      releaseRenders = resolve;
    });
    let releaseWrites = () => {};
    const writes = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const render = vi.fn(() => {
      if (first) {
        first = false;
        throw failure;
      }
      return renders.then(() => rendered);
    });
    const persist = vi.fn(async () => {
      await writes;
      return createStubPersistedMaterial();
    });
    const service = new PuzzleCaptchaService({
      render,
      assertCreateFrequency: async () => undefined,
      materials: { ...verification, createIfInactive: persist }
    });
    const finished = Promise.allSettled(
      Array.from({ length: 25 }, (_, index) =>
        service.create({
          username: `user-${index}@example.com`,
          purpose: 'register'
        })
      )
    );

    try {
      // 同步失败释放后，仍能同时运行十个成功任务，不能泄漏一个名额。
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(11));
      expect(persist).not.toHaveBeenCalled();
      releaseRenders();

      // 写入全部阻塞时，第十一张及后续图片仍能生成，名额仅覆盖渲染。
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(25));
      expect(persist).toHaveBeenCalledTimes(24);
    } finally {
      releaseRenders();
      releaseWrites();
      await finished;
    }
    expect((await finished).filter(({ status }) => status === 'rejected')).toEqual([
      { status: 'rejected', reason: failure }
    ]);
  });

  /** 可控渲染用于阻塞活动名额；清理时让后续任务直接完成，不访问数据库。 */
  const makeQueuedService = () => {
    const releases: (() => void)[] = [];
    let draining = false;
    const render = vi.fn(async () => {
      if (!draining) await new Promise<void>((resolve) => releases.push(resolve));
      return rendered;
    });
    const persist = vi.fn(async () => createStubPersistedMaterial());
    const service = new PuzzleCaptchaService({
      render,
      assertCreateFrequency: async () => undefined,
      materials: { ...verification, createIfInactive: persist }
    });
    return {
      service,
      render,
      persist,
      release: (index: number) => releases[index](),
      drain: () => {
        draining = true;
        releases.forEach((resolve) => resolve());
      }
    };
  };

  it('bounds waiting tasks at 1000, removes them after one minute and reuses their capacity', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const harness = makeQueuedService();
    const failures: unknown[] = [];
    const requests = Array.from({ length: 1010 }, (_, index) =>
      harness.service
        .create({ username: `queue-${index}@example.com`, purpose: 'register' })
        .catch((error) => {
          failures.push(error);
          throw error;
        })
    );
    const finished = Promise.allSettled(requests);
    let freshFinished: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.render).toHaveBeenCalledTimes(10);
      expect(vi.getTimerCount()).toBe(1000);
      await expect(
        harness.service.create({ username: 'overflow@example.com', purpose: 'register' })
      ).rejects.toMatchObject({
        name: 'UserError',
        message: UserErrEnum.captchaRenderQueueFull
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(failures).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(failures).toHaveLength(1000);
      expect(
        failures.every(
          (error) =>
            error instanceof UserError && error.message === UserErrEnum.captchaRenderQueueTimeout
        )
      ).toBe(true);
      expect(harness.render).toHaveBeenCalledTimes(10);
      expect(harness.persist).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      freshFinished = Promise.allSettled([
        harness.service.create({ username: 'fresh@example.com', purpose: 'register' })
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      harness.drain();
      await Promise.all([finished, freshFinished]);
      vi.useRealTimers();
    }
    expect(await freshFinished).toMatchObject([{ status: 'fulfilled' }]);
    // 超时的一千个任务不能在活动任务完成后补做；只有新入队任务开始生成。
    expect(harness.render).toHaveBeenCalledTimes(11);
    expect(harness.persist).toHaveBeenCalledTimes(11);
  });

  it.each([59_999, 60_000])(
    'checks the waiting deadline again before dispatch at %dms',
    async (elapsed) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const harness = makeQueuedService();
      const failures: unknown[] = [];
      const requests = Array.from({ length: 11 }, (_, index) =>
        harness.service
          .create({ username: `boundary-${index}@example.com`, purpose: 'register' })
          .catch((error) => {
            failures.push(error);
            throw error;
          })
      );
      const finished = Promise.allSettled(requests);
      const clock = vi.spyOn(performance, 'now');
      const allowed = elapsed < 60_000;
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.render).toHaveBeenCalledTimes(10);
        // 只推进单调时钟，不触发 timer，模拟事件循环尚未派发超时回调。
        clock.mockReturnValue(elapsed);
        harness.release(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.render).toHaveBeenCalledTimes(allowed ? 11 : 10);
        expect(vi.getTimerCount()).toBe(0);
        if (allowed) {
          // 刚开始执行的任务即使生成超过一分钟，也不会被排队计时器中断。
          await vi.advanceTimersByTimeAsync(60_001);
          expect(failures).toHaveLength(0);
        } else {
          expect(failures).toMatchObject([
            { name: 'UserError', message: UserErrEnum.captchaRenderQueueTimeout }
          ]);
        }
      } finally {
        clock.mockRestore();
        harness.drain();
        await finished;
        vi.useRealTimers();
      }
      expect(harness.render).toHaveBeenCalledTimes(allowed ? 11 : 10);
      expect(harness.persist).toHaveBeenCalledTimes(allowed ? 11 : 10);
    }
  );
});
