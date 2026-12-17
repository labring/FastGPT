/**
 * 单一事实源的 `wf:gate:*` 内存 Lua 语义模拟器（仅测试用）：
 * 供 `packages/dal/test/redis/workflow/runGate.test.ts` 与根 `test/mocks/common/redis.ts` 共享复用，
 * 消除双写漂移；真实 Lua 语法与 1-based ARGV 行为另由 `packages/dal/test/integrations/redis/workflowRunGate.test.ts` 校验。
 */
export const evalWorkflowRunGateScriptInMemory = ({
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

  if (script.includes('-- wf:gate:init')) {
    if (hasKey(key)) return { handled: true, result: 0 };
    const hash = getOrCreateHash(key);
    hash.set('epoch', args[0]);
    hash.set('hasEmittedVisibleStream', '0');
    hash.set('inFlightWriteCount', '0');
    hash.set('handoffRequested', '0');
    hash.set('terminalSealed', '0');
    hash.set('handoffReason', '');
    hash.set('leaseExpectedValue', args[2] ?? '');
    hash.set('usageId', args[3] ?? '');
    hash.set('chatId', args[4] ?? '');
    hash.set('responseChatItemId', args[5] ?? '');
    hash.set('humanDataId', args[6] ?? '');
    hash.set('memoExpiresAtMs', args[7] ?? '0');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:gate:visible')) {
    const hash = getHash(key);
    if (
      !hash ||
      hash.get('terminalSealed') === '1' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: 0 };
    }
    hash.set('hasEmittedVisibleStream', '1');
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:gate:enter_write')) {
    const hash = getHash(key);
    if (
      !hash ||
      hash.get('terminalSealed') === '1' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: -1 };
    }
    const nextCount = Number(hash.get('inFlightWriteCount') ?? '0') + 1;
    hash.set('inFlightWriteCount', String(nextCount));
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: nextCount };
  }

  if (script.includes('-- wf:gate:leave_write')) {
    const hash = getHash(key);
    if (
      !hash ||
      hash.get('terminalSealed') === '1' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: -1 };
    }
    const nextCount = Math.max(0, Number(hash.get('inFlightWriteCount') ?? '0') - 1);
    hash.set('inFlightWriteCount', String(nextCount));
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: nextCount };
  }

  if (script.includes('-- wf:gate:patch')) {
    const hash = getHash(key);
    if (!hash) {
      return { handled: true, result: -1 };
    }
    if (
      hash.get('terminalSealed') === '1' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: 0 };
    }
    for (let i = 2; i + 1 < args.length; i += 2) {
      hash.set(args[i], args[i + 1]);
    }
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:gate:handoff')) {
    const hash = getHash(key);
    if (!hash) return { handled: true, result: ['rejected', 'missing'] };
    if (hash.get('terminalSealed') === '1') {
      return { handled: true, result: ['rejected', 'stale_epoch'] };
    }
    const curEpoch = Number(hash.get('epoch') ?? '0');
    if (curEpoch !== Number(args[0])) {
      return { handled: true, result: ['rejected', 'stale_epoch'] };
    }
    const memoExpiresAtMs = Number(hash.get('memoExpiresAtMs') ?? '0');
    const nowMs = Number(args[5] ?? '0');
    if (memoExpiresAtMs > 0 && nowMs >= memoExpiresAtMs) {
      return { handled: true, result: ['rejected', 'memo_expired'] };
    }
    if (hash.get('hasEmittedVisibleStream') === '1') {
      return { handled: true, result: ['rejected', 'visible_stream'] };
    }
    if (Number(hash.get('inFlightWriteCount') ?? '0') > 0) {
      return { handled: true, result: ['rejected', 'in_flight_write'] };
    }
    if (curEpoch >= Number(args[1])) {
      return { handled: true, result: ['rejected', 'max_epochs'] };
    }
    hash.set('handoffRequested', '1');
    hash.set('handoffReason', args[2] ?? '');
    if (args[3]) hash.set('leaseExpectedValue', args[3]);
    setExpiryMs?.(key, Number(args[4]) * 1000);
    return { handled: true, result: ['allowed', 'ok'] };
  }

  if (script.includes('-- wf:gate:claim_takeover')) {
    const hash = getHash(key);
    if (!hash) {
      return {
        handled: true,
        result: ['missing', 'missing', args[1], '0', '0', '0', '', '', '', '', '', '']
      };
    }
    const curEpoch = Number(hash.get('epoch') ?? '0');
    const sealed = hash.get('terminalSealed') ?? '0';
    const visible = hash.get('hasEmittedVisibleStream') ?? '0';
    const inFlight = Number(hash.get('inFlightWriteCount') ?? '0');
    const handoffReq = hash.get('handoffRequested') ?? '0';
    const handoffReason = hash.get('handoffReason') ?? '';
    const leaseVal = hash.get('leaseExpectedValue') ?? '';
    const usageId = hash.get('usageId') ?? '';
    const chatId = hash.get('chatId') ?? '';
    const responseChatItemId = hash.get('responseChatItemId') ?? '';
    const humanDataId = hash.get('humanDataId') ?? '';
    const memoExpiresAtMs = Number(hash.get('memoExpiresAtMs') ?? '0');
    const expectedFromEpoch = Number(args[0]);
    const targetEpoch = Number(args[1]);
    const maxEpochs = Number(args[2]);
    const nowMs = Number(args[4] ?? '0');
    if (
      curEpoch !== expectedFromEpoch ||
      targetEpoch <= curEpoch ||
      (sealed === '1' && handoffReason === 'zombie_timeout')
    ) {
      return {
        handled: true,
        result: [
          'stale_epoch',
          'stale_epoch',
          String(curEpoch),
          visible,
          String(inFlight),
          handoffReq,
          handoffReason,
          leaseVal,
          usageId,
          chatId,
          responseChatItemId,
          humanDataId
        ]
      };
    }
    let decision = 'resume';
    let reason = 'ok';
    if (sealed === '1') {
      decision = 'redline_interrupted';
      reason = 'terminal_sealed';
    } else if (visible === '1') {
      decision = 'redline_interrupted';
      reason = 'visible_stream';
    } else if (inFlight > 0) {
      decision = 'redline_interrupted';
      reason = 'in_flight_write';
    } else if (memoExpiresAtMs > 0 && nowMs >= memoExpiresAtMs) {
      decision = 'redline_interrupted';
      reason = 'memo_expired';
    } else if (targetEpoch > maxEpochs) {
      decision = 'redline_interrupted';
      reason = 'max_epochs';
    }
    hash.set('epoch', String(targetEpoch));
    hash.set('handoffRequested', '0');
    if (decision === 'redline_interrupted') {
      hash.set('terminalSealed', '1');
    }
    setExpiryMs?.(key, Number(args[3]) * 1000);
    return {
      handled: true,
      result: [
        decision,
        reason,
        String(targetEpoch),
        visible,
        String(inFlight),
        handoffReq,
        handoffReason,
        leaseVal,
        usageId,
        chatId,
        responseChatItemId,
        humanDataId
      ]
    };
  }

  if (script.includes('-- wf:gate:claim_terminal')) {
    const hash = getHash(key);
    if (!hash) {
      return { handled: true, result: -1 };
    }
    if (
      hash.get('terminalSealed') === '1' ||
      Number(hash.get('epoch') ?? '0') !== Number(args[0])
    ) {
      return { handled: true, result: 0 };
    }
    hash.set('terminalSealed', '1');
    hash.set('handoffRequested', '0');
    if (args[1]) {
      hash.set('handoffReason', args[1]);
    }
    setExpiryMs?.(key, Number(args[2]) * 1000);
    return { handled: true, result: 1 };
  }

  if (script.includes('-- wf:gate:delete_if_epoch')) {
    const hash = getHash(key);
    if (!hash || Number(hash.get('epoch') ?? '0') !== Number(args[0])) {
      return { handled: true, result: 0 };
    }
    return { handled: true, result: deleteKey?.(key) ? 1 : 0 };
  }

  if (script.includes('-- wf:gate:seal')) {
    const hash = getOrCreateHash(key);
    if (!hash.has('epoch')) {
      hash.set('epoch', '1');
      hash.set('hasEmittedVisibleStream', '0');
      hash.set('inFlightWriteCount', '0');
    }
    hash.set('handoffRequested', '0');
    hash.set('terminalSealed', '1');
    if (args[0]) {
      hash.set('handoffReason', args[0]);
    }
    setExpiryMs?.(key, Number(args[1]) * 1000);
    return { handled: true, result: 1 };
  }

  return { handled: false };
};
