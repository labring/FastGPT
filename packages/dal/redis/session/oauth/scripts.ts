/** 原子单次消费授权码：读取后立即删除，并发双换票仅首次成功，同时检查逻辑过期时间。 */
export const CONSUME_OAUTH_CODE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return cjson.encode({status='invalid'}) end
redis.call('DEL', KEYS[1])
local data = cjson.decode(raw)
local now = tonumber(ARGV[1])
if now >= data.expiresAt then
  return cjson.encode({status='expired'})
end
return cjson.encode({status='consumed', data=data})
`;

/** 原子将 pending 设备授权转为 approved，并绑定当前已认证账号上下文，保留剩余有效期。 */
export const APPROVE_OAUTH_DEVICE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return cjson.encode({status='invalid'}) end
local data = cjson.decode(raw)
local now = tonumber(ARGV[1])
if now >= data.expiresAt then
  redis.call('DEL', KEYS[1])
  return cjson.encode({status='expired'})
end
if data.status ~= 'pending' then
  return cjson.encode({status='already_approved'})
end
local approval = cjson.decode(ARGV[2])
data.status = 'approved'
data.userId = approval.userId
data.teamId = approval.teamId
data.tmbId = approval.tmbId
data.isRoot = approval.isRoot
data.approvedAt = now
local remainingMs = data.expiresAt - now
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', remainingMs)
return cjson.encode({status='approved'})
`;

/**
 * 原子轮询/消费设备授权（RFC 8628）：
 * - approved：立即 DEL 并返回数据（单次消费防重放）
 * - pending 且距上次轮询不足 interval（含 500ms 时钟抖动容差）：递增 interval 并返回 slow_down
 * - pending 且间隔合法：单调更新 lastPolledAt 并返回 pending
 */
export const POLL_OAUTH_DEVICE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return cjson.encode({status='invalid'}) end
local data = cjson.decode(raw)
local now = tonumber(ARGV[1])
local slowDownIncrement = tonumber(ARGV[2])
local maxInterval = tonumber(ARGV[3])
local expectedClientId = ARGV[4]
if data.clientId ~= expectedClientId then
  return cjson.encode({status='invalid'})
end
if now >= data.expiresAt then
  redis.call('DEL', KEYS[1])
  return cjson.encode({status='expired'})
end
if data.status == 'approved' then
  redis.call('DEL', KEYS[1])
  return cjson.encode({status='approved', data=data})
end
local remainingMs = data.expiresAt - now
local minGapMs = math.max(0, data.interval * 1000 - 500)
if data.lastPolledAt > 0 and (now - data.lastPolledAt) < minGapMs then
  data.interval = math.min(data.interval + slowDownIncrement, maxInterval)
  data.lastPolledAt = math.max(data.lastPolledAt, now)
  redis.call('SET', KEYS[1], cjson.encode(data), 'PX', remainingMs)
  return cjson.encode({status='slow_down'})
end
data.lastPolledAt = math.max(data.lastPolledAt, now)
redis.call('SET', KEYS[1], cjson.encode(data), 'PX', remainingMs)
return cjson.encode({status='pending'})
`;
