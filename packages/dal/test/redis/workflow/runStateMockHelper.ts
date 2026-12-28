/**
 * 单一事实源的 `wf:run:*` 内存 Lua 语义模拟器（仅测试用）：
 * 供 `packages/dal/test/redis/workflow/runState.test.ts` 与根 `test/mocks/common/redis.ts` 共享复用，
 * 消除双写漂移；真实 Lua 语法与 1-based ARGV 行为另由 `packages/dal/test/integrations/redis/workflowRunState.test.ts` 校验。
 */
export const evalWorkflowRunStateScriptInMemory = ({
  script,
  key,
  argv,
  hasKey,
  getHash,
  getOrCreateHash,
  deleteKey,
  setExpiryMs
}: {
  script: string;
  key: string;
  argv: readonly unknown[];
  hasKey: (key: string) => boolean;
  getHash: (key: string) => Map<string, string> | undefined;
  getOrCreateHash: (key: string) => Map<string, string>;
  deleteKey?: (key: string) => boolean;
  setExpiryMs?: (key: string, ttlMs: number) => void;
}): { handled: true; result: unknown } | { handled: false } => {
  const args = argv.map(String);

  if (script.includes('-- wf:run:init')) {
    if (hasKey(key)) return { handled: true, result: 0 };
    const hash = getOrCreateHash(key);
    hash.set('phase', 'running');
    hash.set('epoch', args[0]);
    hash.set('scheduledEpoch', '0');
    hash.set('inFlightVisibleStream', '0');
    hash.set('recoveredWithDirtyVisibleStream', '0');
    hash.set('nonReplayable', '0');
    hash.set('reason', '');
    hash.set('leaseExpectedValue', args[2] ?? '');
    hash.set('usageId', args[3] ?? '');
    hash.set('chatId', args[4] ?? '');
    hash.set('responseChatItemId', args[5] ?? '');
    hash.set('humanDataId', args[6] ?? '');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:visible')) {
    const hash = getHash(key);
    if (
      !hash ||
      hash.get('phase') !== 'running' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: 0 };
    }
    hash.set('inFlightVisibleStream', args[2] ?? '0');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:non_replayable')) {
    const hash = getHash(key);
    if (!hash) return { handled: true, result: -1 };
    if (hash.get('phase') !== 'running') {
      return { handled: true, result: 0 };
    }
    if (args[0] && Number(hash.get('epoch') ?? '0') !== Number(args[0])) {
      return { handled: true, result: 0 };
    }
    hash.set('nonReplayable', '1');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:patch')) {
    const hash = getHash(key);
    if (!hash) return { handled: true, result: -1 };
    if (hash.get('phase') !== 'running' || Number(hash.get('epoch') ?? '0') !== Number(args[0])) {
      return { handled: true, result: 0 };
    }
    for (let i = 2; i + 1 < args.length; i += 2) {
      hash.set(args[i], args[i + 1]);
    }
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:plan_recovery')) {
    const fromEpoch = Number(args[0]);
    const maxEpochs = Number(args[1]);
    const trigger = args[2] ?? '';
    const nextLease = args[3] ?? '';
    const ttlSeconds = Number(args[4]);
    const hash = getHash(key);
    if (!hash) {
      return {
        handled: true,
        result: [
          'missing',
          'missing',
          String(fromEpoch + 1),
          '',
          '0',
          '0',
          '',
          '',
          '',
          '',
          '',
          '',
          '0'
        ]
      };
    }
    const phase = hash.get('phase') ?? '';
    const curEpoch = Number(hash.get('epoch') ?? '0');
    const scheduledEpoch = Number(hash.get('scheduledEpoch') ?? '0');
    const inFlightVisible = hash.get('inFlightVisibleStream') ?? '0';
    const recoveredDirty = hash.get('recoveredWithDirtyVisibleStream') ?? '0';
    const nonReplayable = hash.get('nonReplayable') ?? '0';
    const prevReason = hash.get('reason') ?? '';
    let leaseVal = hash.get('leaseExpectedValue') ?? '';
    const usageId = hash.get('usageId') ?? '';
    const chatId = hash.get('chatId') ?? '';
    const responseChatItemId = hash.get('responseChatItemId') ?? '';
    const humanDataId = hash.get('humanDataId') ?? '';

    const tuple = (
      decision: string,
      reason: string,
      outEpoch: number,
      outPhase: string,
      outReason: string
    ) => ({
      handled: true as const,
      result: [
        decision,
        reason,
        String(outEpoch),
        outPhase,
        inFlightVisible,
        recoveredDirty,
        outReason,
        leaseVal,
        usageId,
        chatId,
        responseChatItemId,
        humanDataId,
        nonReplayable
      ]
    });

    if (curEpoch !== fromEpoch) {
      return tuple('stale_epoch', 'stale_epoch', curEpoch, phase, prevReason);
    }

    if (phase === 'scheduled') {
      if (trigger === 'stall' && scheduledEpoch === fromEpoch + 1) {
        if (fromEpoch >= maxEpochs) {
          hash.set('epoch', String(scheduledEpoch));
          hash.set('scheduledEpoch', '0');
          hash.set('phase', 'terminal_sealed');
          hash.set('reason', 'max_epochs');
          setExpiryMs?.(key, ttlSeconds * 1000);
          return tuple(
            'settle_interrupted',
            'max_epochs',
            scheduledEpoch,
            'terminal_sealed',
            'max_epochs'
          );
        }
        setExpiryMs?.(key, ttlSeconds * 1000);
        return tuple('already_scheduled', 'ok', scheduledEpoch, 'scheduled', prevReason);
      }
      return tuple('stale_epoch', 'stale_epoch', curEpoch, phase, prevReason);
    }

    if (phase === 'terminal_sealed') {
      if (trigger === 'shutdown' || prevReason === 'zombie_timeout') {
        return tuple('stale_epoch', 'stale_epoch', curEpoch, phase, prevReason);
      }
      const nextEpoch = fromEpoch + 1;
      hash.set('epoch', String(nextEpoch));
      hash.set('scheduledEpoch', '0');
      hash.set('phase', 'terminal_sealed');
      setExpiryMs?.(key, ttlSeconds * 1000);
      return tuple(
        'settle_interrupted',
        'terminal_sealed',
        nextEpoch,
        'terminal_sealed',
        prevReason
      );
    }

    if (phase !== 'running') {
      return tuple('stale_epoch', 'stale_epoch', curEpoch, phase, prevReason);
    }

    if (nonReplayable === '1') {
      if (trigger === 'shutdown') {
        return tuple('rejected', 'non_replayable', curEpoch, phase, prevReason);
      }
      const nextEpoch = fromEpoch + 1;
      hash.set('epoch', String(nextEpoch));
      hash.set('scheduledEpoch', '0');
      hash.set('phase', 'terminal_sealed');
      hash.set('reason', 'non_replayable');
      setExpiryMs?.(key, ttlSeconds * 1000);
      return tuple(
        'settle_interrupted',
        'non_replayable',
        nextEpoch,
        'terminal_sealed',
        'non_replayable'
      );
    }

    if (fromEpoch >= maxEpochs) {
      if (trigger === 'shutdown') {
        return tuple('rejected', 'max_epochs', curEpoch, phase, prevReason);
      }
      const nextEpoch = fromEpoch + 1;
      hash.set('epoch', String(nextEpoch));
      hash.set('scheduledEpoch', '0');
      hash.set('phase', 'terminal_sealed');
      hash.set('reason', 'max_epochs');
      setExpiryMs?.(key, ttlSeconds * 1000);
      return tuple('settle_interrupted', 'max_epochs', nextEpoch, 'terminal_sealed', 'max_epochs');
    }

    const nextEpoch = fromEpoch + 1;
    hash.set('phase', 'scheduled');
    hash.set('scheduledEpoch', String(nextEpoch));
    hash.set('reason', trigger);
    if (nextLease) {
      hash.set('leaseExpectedValue', nextLease);
      leaseVal = nextLease;
    }
    setExpiryMs?.(key, ttlSeconds * 1000);
    return tuple('schedule', 'ok', nextEpoch, 'scheduled', trigger);
  }

  if (script.includes('-- wf:run:rollback_schedule')) {
    const hash = getHash(key);
    const expectedFromEpoch = Number(args[0]);
    if (
      !hash ||
      hash.get('phase') !== 'scheduled' ||
      Number(hash.get('epoch') ?? '0') !== expectedFromEpoch ||
      Number(hash.get('scheduledEpoch') ?? '0') !== expectedFromEpoch + 1
    ) {
      return { handled: true, result: 0 };
    }
    hash.set('phase', 'running');
    hash.set('scheduledEpoch', '0');
    hash.set('reason', '');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:activate')) {
    const targetEpoch = Number(args[0]);
    const ttlSeconds = Number(args[1]);
    const hash = getHash(key);
    if (!hash) {
      return {
        handled: true,
        result: [
          'missing',
          'missing',
          String(targetEpoch),
          '',
          '0',
          '0',
          '',
          '',
          '',
          '',
          '',
          '',
          '0'
        ]
      };
    }
    const phase = hash.get('phase') ?? '';
    const curEpoch = Number(hash.get('epoch') ?? '0');
    const scheduledEpoch = Number(hash.get('scheduledEpoch') ?? '0');
    const prevInFlightVisible = hash.get('inFlightVisibleStream') ?? '0';
    const prevRecoveredDirty = hash.get('recoveredWithDirtyVisibleStream') ?? '0';
    const nonReplayable = hash.get('nonReplayable') ?? '0';
    const prevReason = hash.get('reason') ?? '';
    const leaseVal = hash.get('leaseExpectedValue') ?? '';
    const usageId = hash.get('usageId') ?? '';
    const chatId = hash.get('chatId') ?? '';
    const responseChatItemId = hash.get('responseChatItemId') ?? '';
    const humanDataId = hash.get('humanDataId') ?? '';

    const tuple = (
      decision: string,
      reason: string,
      outEpoch: number,
      outPhase: string,
      outInFlight: string,
      outRecoveredDirty: string,
      outReason: string
    ) => ({
      handled: true as const,
      result: [
        decision,
        reason,
        String(outEpoch),
        outPhase,
        outInFlight,
        outRecoveredDirty,
        outReason,
        leaseVal,
        usageId,
        chatId,
        responseChatItemId,
        humanDataId,
        nonReplayable
      ]
    });

    if (phase !== 'scheduled' || scheduledEpoch !== targetEpoch) {
      return tuple(
        'stale_epoch',
        'stale_epoch',
        curEpoch,
        phase,
        prevInFlightVisible,
        prevRecoveredDirty,
        prevReason
      );
    }

    const nextRecoveredDirty =
      prevInFlightVisible === '1' || prevRecoveredDirty === '1' ? '1' : '0';
    hash.set('phase', 'running');
    hash.set('epoch', String(targetEpoch));
    hash.set('scheduledEpoch', '0');
    hash.set('inFlightVisibleStream', '0');
    hash.set('recoveredWithDirtyVisibleStream', nextRecoveredDirty);
    setExpiryMs?.(key, ttlSeconds * 1000);
    return tuple('activated', 'ok', targetEpoch, 'running', '0', nextRecoveredDirty, prevReason);
  }

  if (script.includes('-- wf:run:claim_terminal')) {
    const hash = getHash(key);
    if (!hash) return { handled: true, result: -1 };
    if (hash.get('phase') !== 'running' || Number(hash.get('epoch') ?? '0') !== Number(args[0])) {
      return { handled: true, result: 0 };
    }
    hash.set('phase', 'terminal_sealed');
    hash.set('scheduledEpoch', '0');
    if (args[1]) hash.set('reason', args[1]);
    setExpiryMs?.(key, Number(args[2]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:run:delete_if_epoch')) {
    const hash = getHash(key);
    if (
      !hash ||
      hash.get('phase') === 'scheduled' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: 0 };
    }
    return { handled: true, result: deleteKey?.(key) ? 1 : 0 };
  }

  if (script.includes('-- wf:run:seal')) {
    const hash = getOrCreateHash(key);
    if (hash.size === 0) {
      hash.set('phase', 'terminal_sealed');
      hash.set('epoch', '1');
      hash.set('scheduledEpoch', '0');
      hash.set('inFlightVisibleStream', '0');
      hash.set('recoveredWithDirtyVisibleStream', '0');
      hash.set('nonReplayable', '0');
      hash.set('reason', args[0] ?? 'terminal');
    } else {
      hash.set('phase', 'terminal_sealed');
      hash.set('scheduledEpoch', '0');
      if (args[0]) hash.set('reason', args[0]);
    }
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  return { handled: false };
};
