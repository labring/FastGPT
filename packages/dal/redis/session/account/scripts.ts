/** 仅在会话键不存在时创建账号会话并设置绝对/刷新过期上限。 */
export const CREATE_ACCOUNT_SESSION_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'data', ARGV[1])
redis.call('PEXPIREAT', KEYS[1], ARGV[2])
return 1
`;

/** 读取账号会话主记录；键不存在返回 nil，键类型异常返回 0 由上层按损坏数据处理。 */
export const GET_ACCOUNT_SESSION_DATA_SCRIPT = `
local t = redis.call('TYPE', KEYS[1]).ok
if t == 'none' then return nil end
if t ~= 'hash' then return 0 end
return redis.call('HGET', KEYS[1], 'data')
`;

export const WAS_ACCOUNT_SESSION_CONSUMED_SCRIPT =
  "return redis.call('HGET', KEYS[1], 'used:' .. ARGV[1]) == ARGV[2] and 1 or 0";

export const IS_ACCOUNT_SESSION_REPLAY_PROOF_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local data = cjson.decode(raw)
return data.refreshHash == ARGV[1] and data.generation == tonumber(ARGV[2])
  and data.contextVersion == tonumber(ARGV[3]) and 1 or 0
`;

/** 原子轮换双凭证并写入短期加密幂等结果；窗口外重放已消费 RT 时撤销整条设备会话。 */
export const ROTATE_ACCOUNT_SESSION_SCRIPT = `
local raw = redis.call('HGET', KEYS[1], 'data')
if not raw then return cjson.encode({status='revoked'}) end
local current = cjson.decode(raw)
local now = tonumber(ARGV[1])
if now >= current.refreshExpiresAt or now >= current.absoluteExpiresAt then
  redis.call('DEL', KEYS[1], KEYS[2])
  return cjson.encode({status='expired'})
end
local proof = ARGV[2]
if proof ~= current.refreshHash then
  local consumedContext = redis.call('HGET', KEYS[1], 'used:' .. proof)
  if not consumedContext or tonumber(consumedContext) ~= current.contextVersion then
    return cjson.encode({status='invalid'})
  end
  local replayRaw = redis.call('GET', KEYS[2])
  if replayRaw then
    local replay = cjson.decode(replayRaw)
    if replay.refreshHash == proof and replay.generation == current.generation
      and replay.contextVersion == current.contextVersion then
      return cjson.encode({status='replayed', data=current, envelope=replay.envelope})
    end
  end
  redis.call('DEL', KEYS[1], KEYS[2])
  return cjson.encode({status='reuse'})
end
if ARGV[3] == current.accessHash and current.accessExpiresAt - now > tonumber(ARGV[4]) then
  return cjson.encode({status='fresh', data=current})
end
-- 本轮幂等结果仍有效时不连续换代；绝对上限临近时 AT 也可能已经进入预刷新区间。
if current.accessExpiresAt > now then
  local replayRaw = redis.call('GET', KEYS[2])
  if replayRaw then
    local replay = cjson.decode(replayRaw)
    if replay.generation == current.generation and replay.contextVersion == current.contextVersion then
      if ARGV[3] == current.accessHash then
        return cjson.encode({status='fresh', data=current})
      end
      return cjson.encode({status='replayed', data=current, envelope=replay.envelope})
    end
  end
end
local next = cjson.decode(ARGV[5])
if next.contextVersion ~= current.contextVersion or next.generation ~= current.generation + 1 then
  return cjson.encode({status='conflict'})
end
if next.userId ~= current.userId or next.teamId ~= current.teamId or next.tmbId ~= current.tmbId
  or next.isRoot ~= current.isRoot or next.createdAt ~= current.createdAt
  or next.absoluteExpiresAt ~= current.absoluteExpiresAt then
  return cjson.encode({status='conflict'})
end
if next.accessExpiresAt <= now or next.accessExpiresAt > next.refreshExpiresAt
  or next.refreshExpiresAt > current.absoluteExpiresAt then
  return cjson.encode({status='conflict'})
end
next.previousAccessHash = current.accessHash
next.previousAccessExpiresAt = current.accessExpiresAt
local encodedNext = cjson.encode(next)
local replay = cjson.encode({refreshHash=proof, generation=next.generation,
  contextVersion=next.contextVersion, envelope=ARGV[6]})
redis.call('HSET', KEYS[1], 'data', encodedNext, 'used:' .. proof, current.contextVersion)
redis.call('PEXPIREAT', KEYS[1], next.refreshExpiresAt)
redis.call('SET', KEYS[2], replay, 'PX', ARGV[7])
return cjson.encode({status='rotated', data=next, envelope=ARGV[6]})
`;

/** 安全上下文变更（改密 / 切团队）原子升版并清除旧刷新幂等结果。 */
export const REPLACE_ACCOUNT_SESSION_SCRIPT = `
local raw = redis.call('HGET', KEYS[1], 'data')
if not raw then return 0 end
local current = cjson.decode(raw)
local next = cjson.decode(ARGV[1])
local now = tonumber(ARGV[2])
if now >= current.refreshExpiresAt or now >= current.absoluteExpiresAt then return 0 end
if current.generation ~= tonumber(ARGV[3]) or current.contextVersion ~= tonumber(ARGV[4]) then return 0 end
if next.generation ~= current.generation + 1 or next.contextVersion ~= current.contextVersion + 1
  or next.userId ~= current.userId or next.isRoot ~= current.isRoot
  or next.createdAt ~= current.createdAt or next.absoluteExpiresAt ~= current.absoluteExpiresAt
  or next.refreshExpiresAt > current.refreshExpiresAt or next.accessExpiresAt > next.refreshExpiresAt
  or next.accessExpiresAt <= now then return 0 end
redis.call('HSET', KEYS[1], 'data', ARGV[1])
redis.call('PEXPIREAT', KEYS[1], next.refreshExpiresAt)
redis.call('DEL', KEYS[2])
return 1
`;
