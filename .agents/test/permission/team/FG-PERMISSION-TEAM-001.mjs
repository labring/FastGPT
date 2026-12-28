import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runNodeCase } from '../../support/runtime.mjs';
import { prepareDevEnvironment } from '../../support/environment.mjs';
import { appKeyWorld, appKeyService } from '../../support/app-key.mjs';
import { poll, required, success, permissionDenied } from '../../support/scenario.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');

/** 每个破坏性变体只新建团队/账号/应用资源，复用同一本地 dev 及已配置的服务。 */
async function world(context, variant, { ownApp = false } = {}) {
  const prepared = await prepareDevEnvironment({
    sourceEnv: required(context.fixture.devSourceEnv, 'devSourceEnv'),
    baseUrl: context.fixture.baseUrl
  });
  Object.assign(process.env, prepared.secrets);
  context.itemFinalizers.push(async () => {
    context.observations.push({ label: '本轮 dev 团队回收', value: await prepared.dispose() });
  });
  const scoped = { ...context, fixture: prepared.fixture };
  const w = await appKeyWorld(scoped);
  const { c, W, X } = w;
  async function transfer(appId, ownerRole, operator = 'owner') {
    success(
      await c.request({
        role: operator,
        kind: 'state',
        route: '/api/proApi/core/app/changeOwner',
        body: { appId, ownerId: c.actor(ownerRole).tmbId }
      })
    );
    assert.equal(
      String((await w.db.collection('apps').findOne({ _id: w.oid(appId) })).tmbId),
      c.actor(ownerRole).tmbId
    );
  }
  await transfer(W, 'B');
  await transfer(X, 'C');
  const Kx = await w.createKey('A', X);
  const personal = w.personal('A');
  const personalRow = await w.db.collection('openapis').findOne({ apiKey: personal.value });
  const keys = [w.Ka, Kx];
  let V, Kv;
  if (ownApp) {
    V = await w.app('subject-owned');
    await transfer(V, 'A');
    Kv = await w.createKey('A', V);
    keys.push(Kv);
  }
  c.record('交接变体基线', {
    variant,
    teamId: c.fixture.teamId,
    actors: Object.fromEntries(
      Object.entries(c.fixture.actors).map(([role, actor]) => [
        role,
        { tmbId: actor.tmbId, userId: actor.userId }
      ])
    ),
    W,
    X,
    V,
    keys: keys.map((key) => ({ id: key.id, appId: key.appId, tmbId: key.tmbId }))
  });
  return {
    ...w,
    scoped,
    prepared,
    transfer,
    Kx,
    otherOwnerKey: w.Kx,
    personal: { ...personal, id: String(personalRow._id) },
    keys,
    V,
    Kv
  };
}

/** 交接窗口不发业务请求，比较除归属外的全部 Key 字段及明文摘要。 */
async function keyState(w, keys) {
  return Promise.all(
    keys.map(async (key) => {
      const row = await w.db.collection('openapis').findOne({ _id: w.oid(key.id) });
      assert.ok(row);
      const { apiKey, ...metadata } = row;
      return { ...metadata, id: String(row._id), keyHash: sha(apiKey) };
    })
  );
}
async function assertHandover(w, before, expected) {
  const after = await keyState(
    w,
    before.map((row) => ({ id: row.id }))
  );
  for (let index = 0; index < before.length; index++) {
    const old = before[index],
      current = after[index];
    assert.equal(String(current.tmbId), expected[old.id] ?? String(old.tmbId));
    assert.deepEqual({ ...current, tmbId: undefined }, { ...old, tmbId: undefined });
  }
  w.c.record('Key 交接恒等核对', { before, after });
}

/** 核对个人 Key 不转移归属、不改明文与其他元数据，仅按预期切换 disabled 状态。 */
async function assertPersonalState(w, beforePersonal, { disabled }) {
  const [current] = await keyState(w, [{ id: beforePersonal.id }]);
  assert.equal(String(current.tmbId), String(beforePersonal.tmbId));
  assert.equal(Boolean(current.disabled), disabled);
  assert.deepEqual({ ...current, disabled: undefined }, { ...beforePersonal, disabled: undefined });
  w.c.record('个人 Key 状态核对', { before: beforePersonal, after: current, disabled });
}

/** 用同一真实数据库变更流核对离职自有应用与 Key 的提交顺序，不以最终归属替代顺序证据。 */
async function ownerFirst(w, action) {
  if (!w.V) return action();
  const app = await w.db.collection('apps').findOne({ _id: w.oid(w.V) });
  if (String(app?.tmbId) !== w.c.actor('A').tmbId) return action();
  const stream = w.db.watch(
    [
      {
        $match: {
          operationType: 'update',
          $or: [
            { 'ns.coll': 'apps', 'documentKey._id': w.oid(w.V) },
            { 'ns.coll': 'openapis', 'documentKey._id': w.oid(w.Kv.id) }
          ]
        }
      }
    ],
    { maxAwaitTimeMS: 1000 }
  );
  try {
    await stream.tryNext();
    const result = await action();
    const events = [];
    await poll(async () => {
      const event = await stream.tryNext();
      if (event?.updateDescription.updatedFields.tmbId) events.push(event);
      assert.equal(events.length, 2);
    }, 20000);
    assert.deepEqual(
      events.map((event) => event.ns.coll),
      ['apps', 'openapis']
    );
    for (const event of events)
      assert.equal(String(event.updateDescription.updatedFields.tmbId), w.c.actor('owner').tmbId);
    assert.equal(String(events[0].clusterTime), String(events[1].clusterTime));
    w.c.record(
      '先转应用再转应用 Key 的真实提交顺序',
      events.map((event) => ({
        collection: event.ns.coll,
        id: String(event.documentKey._id),
        owner: String(event.updateDescription.updatedFields.tmbId),
        clusterTime: String(event.clusterTime),
        transaction: event.txnNumber?.toString()
      }))
    );
    return result;
  } finally {
    await stream.close();
  }
}

const memberStatus = async (w, role = 'A') =>
  (await w.db.collection('team_members').findOne({ _id: w.oid(w.c.actor(role).tmbId) })).status;

const appOwner = async (w, appId) =>
  String((await w.db.collection('apps').findOne({ _id: w.oid(appId) })).tmbId);

async function remove(w, { role = 'A', leave = false, action, transferRole = 'owner' } = {}) {
  const transferTmbId = w.c.actor(transferRole).tmbId;
  const query = new URLSearchParams(
    leave
      ? { transferTmbId }
      : {
          tmbId: w.c.actor(role).tmbId,
          transferTmbId
        }
  );
  if (!leave && action) query.set('action', action);
  success(
    await ownerFirst(w, () =>
      w.c.request({
        role: leave ? role : 'owner',
        kind: 'state',
        method: 'DELETE',
        route:
          (leave
            ? '/api/proApi/support/user/team/member/leave?'
            : '/api/proApi/support/user/team/member/delete?') + query.toString()
      })
    )
  );
  assert.equal(await memberStatus(w, role), 'leave');
}
async function service(w, action, extra = {}) {
  return appKeyService(w.scoped, w.c, 'lifecycle', {
    action,
    memberId: w.c.actor('A').tmbId,
    ...extra
  });
}
async function personalDenied(w) {
  const chatId = w.label('personal-refused');
  const response = await w.c.request({
    kind: 'key',
    keyValue: w.personal.value,
    route: '/api/v2/chat/completions',
    body: {
      appId: w.W,
      chatId,
      messages: [{ role: 'user', content: 'probe' }],
      stream: false
    }
  });
  // getTmbInfoByTmbId 对离职成员返回该固定业务错误；不能接受任意 500。
  if (response.json?.message === 'member not exist') assert.equal(response.error, true);
  else permissionDenied(response);
  assert.equal(await w.db.collection('chats').countDocuments({ teamId: w.teamId, chatId }), 0);
}
/** 同时保存 customUid 和默认成员 UID 文件；复用后仍按原会话的文件归属读取。 */
async function historyFile(w, key, appId, defaultIdentity = false) {
  const uid = defaultIdentity ? w.c.actor('A').tmbId : w.label('visitor');
  const chat = await w.completion(key, appId, {
    uid,
    ...(defaultIdentity ? { body: { customUid: null } } : {})
  });
  const bytes = Buffer.from(w.label('handover-file') + '\n');
  const post = success(
    await w.keyRequest(key, '/api/core/chat/file/presignChatFilePostUrl', {
      chatId: chat.chatId,
      filename: 'FG-TEST.txt',
      contentType: 'text/plain',
      size: bytes.length
    })
  );
  w.scoped.secrets.add(post.url);
  const uploaded = await fetch(post.url, {
    method: 'PUT',
    headers: post.headers,
    body: bytes,
    signal: AbortSignal.timeout(30000)
  });
  assert.ok(uploaded.ok);
  const file = { key: post.key, chatId: chat.chatId, bytes, appId, credential: key };
  await readFileByKey(w, file);
  return { ...chat, file, defaultIdentity };
}
async function readFileByKey(w, file) {
  const url = success(
    await w.keyRequest(file.credential, '/api/core/chat/file/presignChatFileGetUrl', {
      chatId: file.chatId,
      key: file.key
    })
  );
  w.scoped.secrets.add(url);
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200);
  assert.equal(sha(Buffer.from(await response.arrayBuffer())), sha(file.bytes));
  const checks = w.scoped.resources.get('storage-check:' + file.appId) ?? [];
  checks.push(url);
  w.scoped.resources.set('storage-check:' + file.appId, checks);
  w.c.record('交接后真实文件核对', {
    appId: file.appId,
    chatId: file.chatId,
    key: file.key,
    sha256: sha(file.bytes)
  });
}
async function continued(w, key, appId, history) {
  const current = success(
    await w.keyRequest(
      key,
      '/api/core/chat/init?' + new URLSearchParams({ chatId: history.chatId }),
      undefined,
      'GET'
    )
  );
  assert.ok(current);
  await readFileByKey(w, history.file);
  const storedKey = await w.db.collection('openapis').findOne({ _id: w.oid(key.id) });
  await w.completion(key, appId, {
    chatId: history.chatId,
    uid: history.defaultIdentity ? String(storedKey.tmbId) : history.uid,
    ...(history.defaultIdentity ? { bucketUserId: history.uid } : {}),
    ...(history.defaultIdentity ? { body: { customUid: null } } : {}),
    round: 2
  });
  const fresh = await w.completion(key, appId, { uid: w.label('new-user') });
  assert.equal(String(fresh.chats[0].tmbId), String(storedKey.tmbId));
}
async function immutableChats(w, histories) {
  const rows = await Promise.all(
    histories.map(({ chatId, file }) =>
      w.db
        .collection('chats')
        .findOne(
          { appId: w.oid(file.appId), chatId },
          { projection: { _id: 1, tmbId: 1, outLinkUid: 1 } }
        )
    )
  );
  return rows;
}

/** 按完整业务子场景执行；每个破坏性变体准备新资源，统一在 itemFinalizers 中收尾。 */
async function execute(context) {
  if (context.itemId === 'T1') {
    for (const leave of [false, true]) {
      const w = await world(context, leave ? '主动离开' : '管理员移出');
      const foreign = await w.foreignApp();
      const histories = [await historyFile(w, w.Ka, w.W), await historyFile(w, w.Kx, w.X, true)];
      const chats = await immutableChats(w, histories);
      const before = await keyState(w, [...w.keys, w.Kb, foreign.key]);
      const [beforePersonal] = await keyState(w, [w.personal]);
      await remove(w, { role: 'A', leave });
      await assertHandover(w, before, {
        [w.Ka.id]: w.c.actor('B').tmbId,
        [w.Kx.id]: w.c.actor('C').tmbId
      });
      await assertPersonalState(w, beforePersonal, { disabled: true });
      assert.deepEqual(await immutableChats(w, histories), chats);
      await personalDenied(w);
      await continued(w, w.Ka, w.W, histories[0]);
      await continued(w, w.Kx, w.X, histories[1]);
    }
    return '移出与主动离开均按各应用 owner 交接；原 Key、旧历史、custom/default UID 文件继续可用，个人凭证失效';
  }
  if (context.itemId === 'T2') {
    for (const full of [false, true]) {
      const w = await world(context, full ? '接收人个人额度已满' : '应用 owner 离职', {
        ownApp: true
      });
      if (full)
        for (let index = 0; index < w.c.fixture.appKeys.maxKeyCount; index++)
          await w.createKey('owner');
      const histories = [];
      for (const key of w.keys) histories.push(await historyFile(w, key, key.appId));
      const chats = await immutableChats(w, histories);
      const before = await keyState(w, w.keys);
      await remove(w);
      assert.equal(
        String((await w.db.collection('apps').findOne({ _id: w.oid(w.V) })).tmbId),
        w.c.actor('owner').tmbId
      );
      await assertHandover(w, before, {
        [w.Ka.id]: w.c.actor('B').tmbId,
        [w.Kx.id]: w.c.actor('C').tmbId,
        [w.Kv.id]: w.c.actor('owner').tmbId
      });
      assert.deepEqual(await immutableChats(w, histories), chats);
      for (let index = 0; index < w.keys.length; index++)
        await continued(w, w.keys[index], w.keys[index].appId, histories[index]);
    }
    return '先转应用再转 Key，各应用目标正确；接收人个人额度已满仍可交接并复用原 Key';
  }
  if (context.itemId === 'T3') {
    const w = await world(context, '主动转让指定应用');
    const history = await historyFile(w, w.Kb, w.W);
    const stable = await keyState(w, [w.Ka, w.Kb, w.Kx, w.otherOwnerKey]);
    await w.transfer(w.W, 'M', 'B');
    await assertHandover(w, stable, { [w.Kb.id]: w.c.actor('M').tmbId });
    const value = success(
      await w.c.request({
        role: 'M',
        kind: 'state',
        route: '/api/support/openapi/copy',
        body: { id: w.Ka.id },
        metadataOnly: true
      })
    );
    context.secrets.add(value);
    assert.equal(value, w.Ka.value);
    await continued(w, w.Kb, w.W, history);
    return '只转移指定应用旧 owner 的 Key；其他管理员 Key 和其他应用 Key 不变，新 owner 可管理并复用原 Key';
  }
  if (context.itemId === 'T4') {
    const w = await world(context, '应用及文件夹删除');
    const foreign = await w.foreignApp();
    const control = await keyState(w, [w.Kx, w.personal, foreign.key]);
    await w.completion(w.Ka, w.W);
    success(
      await w.c.request({
        role: 'owner',
        kind: 'state',
        method: 'DELETE',
        route: '/api/core/app/del?appId=' + w.W
      })
    );
    const refused = await w.keyRequest(w.Ka, '/api/v2/chat/completions', {
      chatId: w.label('deleted'),
      messages: [{ role: 'user', content: 'probe' }],
      stream: false
    });
    assert.equal(refused.error, true);
    assert.ok(['appUnExist', 'unAuthApiKey'].includes(refused.json?.statusText));
    const folderName = 'FG-TEST-' + w.label('folder');
    success(
      await w.c.request({
        role: 'owner',
        kind: 'state',
        route: '/api/core/app/folder/create',
        body: { name: folderName, type: 'folder' }
      })
    );
    const folder = await w.db.collection('apps').findOne({ teamId: w.teamId, name: folderName });
    assert.ok(folder);
    w.apps.set(String(folder._id), { teamId: w.teamId, role: 'owner' });
    const children = [];
    for (let index = 0; index < 2; index++) {
      const appId = await w.app('child-' + index);
      await w.db
        .collection('apps')
        .updateOne(
          { _id: w.oid(appId), teamId: w.teamId },
          { $set: { parentId: folder._id, ancestorIds: [folder._id] } }
        );
      children.push({ appId, key: await w.createKey('owner', appId) });
    }
    const deleted = success(
      await w.c.request({
        role: 'owner',
        kind: 'state',
        route: '/api/core/app/batch/delete',
        body: { ids: [String(folder._id)] }
      })
    );
    assert.deepEqual(deleted.failedIds, []);
    for (const child of children) {
      assert.ok(deleted.affectedIds.includes(child.appId));
      const response = await w.keyRequest(child.key, '/api/v2/chat/completions', {
        messages: [{ role: 'user', content: 'probe' }],
        stream: false
      });
      assert.equal(response.error, true);
      assert.ok(['appUnExist', 'unAuthApiKey'].includes(response.json?.statusText));
    }
    await poll(async () => {
      assert.equal(
        await w.db
          .collection('openapis')
          .countDocuments({ appId: { $in: [w.W, ...children.map((row) => row.appId)] } }),
        0
      );
    }, 60000);
    await assertHandover(w, control, {});
    return '应用软删除即拒绝原 Key；文件夹批量删除覆盖子应用，绑定 Key 被清理且对照凭证不变';
  }
  if (context.itemId === 'T5') {
    const w = await world(context, '真实回滚与交接竞争', { ownApp: true });
    const before = await keyState(w, w.keys);
    await w.db
      .collection('team_members')
      .updateOne({ _id: w.oid(w.c.actor('B').tmbId) }, { $set: { status: 'leave' } });
    const rejected = await w.c.request({
      role: 'owner',
      kind: 'state',
      method: 'DELETE',
      route:
        '/api/proApi/support/user/team/member/delete?tmbId=' +
        w.c.actor('A').tmbId +
        '&transferTmbId=' +
        w.c.actor('owner').tmbId
    });
    assert.equal(rejected.error, true);
    assert.match(JSON.stringify(rejected.json), /Application Key owner is invalid/);
    assert.equal(
      String((await w.db.collection('apps').findOne({ _id: w.oid(w.V) })).tmbId),
      w.c.actor('A').tmbId
    );
    await assertHandover(w, before, {});
    await w.db
      .collection('team_members')
      .updateOne({ _id: w.oid(w.c.actor('B').tmbId) }, { $set: { status: 'active' } });
    await service(w, 'rollback-after-write');
    await assertHandover(w, before, {});
    await w.prepared.relogin('A');
    const late = await w.createKey('A', w.W);
    await service(w, 'create-under-lock', {
      baseUrl: w.c.fixture.baseUrl,
      stateFile: w.c.secret(w.c.actor('A').stateEnv),
      body: { type: 'app', appId: w.W, name: ('FG-TEST-' + w.label('during-lock')).slice(0, 50) }
    });
    await remove(w);
    const delayed = await w.c.request({
      role: 'A',
      kind: 'state',
      route: '/api/support/openapi/create',
      body: { type: 'app', appId: w.W, name: ('FG-TEST-' + w.label('after-leave')).slice(0, 50) }
    });
    permissionDenied(delayed);
    assert.equal(
      String((await w.db.collection('openapis').findOne({ _id: w.oid(late.id) })).tmbId),
      w.c.actor('B').tmbId
    );
    const race = await world(context, '应用转让与移出竞争');
    await service(race, 'race-owner-leave', { appId: race.W, newOwnerId: race.c.actor('M').tmbId });
    return '非法接收人和提交前真实故障均回滚 Mongo；创建前/占锁中/离职后边界正确，移出与转让竞争显式重试后归属收敛';
  }
  if (context.itemId === 'T6') {
    const w = await world(context, '同步待确认离开与交接', { ownApp: true });
    const history = await historyFile(w, w.Ka, w.W);
    const before = await keyState(w, w.keys);
    const [beforePersonal] = await keyState(w, [w.personal]);
    const actors = Object.entries(w.c.fixture.actors).map(([role, actor]) => ({
      role,
      username: actor.username,
      memberName: actor.name
    }));
    const withoutA = actors
      .filter((actor) => actor.role !== 'A')
      .map(({ username, memberName }) => ({ username, memberName }));
    const allActors = actors.map(({ username, memberName }) => ({ username, memberName }));

    // 1. 同步消失先进入 pendingLeave：保留自有应用、应用 Key 与个人 Key（未 disabled），交接确认前个人 Key 与应用 Key 均持续可用。
    await service(w, 'sync', { latestUserList: withoutA });
    assert.equal(await memberStatus(w), 'pendingLeave');
    assert.equal(await appOwner(w, w.V), w.c.actor('A').tmbId);
    await assertHandover(w, before, {});
    await assertPersonalState(w, beforePersonal, { disabled: false });
    await w.completion(w.personal, w.W, {
      uid: w.personal.tmbId,
      body: { appId: w.W, customUid: undefined }
    });
    await readFileByKey(w, history.file);
    await w.completion(w.Ka, w.W, { uid: w.label('pending-leave-member') });

    // 2. 确认前上游恢复：成员自动复原为 active，自有应用与全部 Key 保持原归属（刷新调用后的凭证快照用于核对交接/恢复窗口零额外改写）。
    const beforeRestore = await keyState(w, w.keys);
    const [beforeRestorePersonal] = await keyState(w, [w.personal]);
    await service(w, 'sync', { latestUserList: allActors });
    assert.equal(await memberStatus(w), 'active');
    assert.equal(await appOwner(w, w.V), w.c.actor('A').tmbId);
    await assertHandover(w, beforeRestore, {});
    await assertPersonalState(w, beforeRestorePersonal, { disabled: false });

    // 3. 再次同步消失后由管理员显式确认离开（action=confirmLeave）：先转应用再按各应用 owner 交接 Key，并停用个人 Key。
    await service(w, 'sync', { latestUserList: withoutA });
    assert.equal(await memberStatus(w), 'pendingLeave');
    await remove(w, { action: 'confirmLeave' });
    assert.equal(await appOwner(w, w.V), w.c.actor('owner').tmbId);
    await assertHandover(w, beforeRestore, {
      [w.Ka.id]: w.c.actor('B').tmbId,
      [w.Kx.id]: w.c.actor('C').tmbId,
      [w.Kv.id]: w.c.actor('owner').tmbId
    });
    await assertPersonalState(w, beforeRestorePersonal, { disabled: true });
    await personalDenied(w);
    const stateAfterConfirm = await keyState(w, w.keys);
    await continued(w, w.Ka, w.W, history);

    // 4. 确认离开后上游再次恢复：成员恢复为 active，已交接的应用与 Key 不自动夺回，已停用个人 Key 仍不可用。
    await service(w, 'sync', { latestUserList: allActors });
    assert.equal(await memberStatus(w), 'active');
    assert.equal(await appOwner(w, w.V), w.c.actor('owner').tmbId);
    for (const key of w.keys)
      assert.equal(
        String((await w.db.collection('openapis').findOne({ _id: w.oid(key.id) })).tmbId),
        String(stateAfterConfirm.find((row) => row.id === key.id).tmbId)
      );
    await assertPersonalState(w, beforeRestorePersonal, { disabled: true });
    await personalDenied(w);

    return '同步消失进入 pendingLeave 保留资源与原归属；确认前恢复无损复原，确认离开后先转应用再转 Key 并停用个人凭证，后续恢复不夺回';
  }
  if (context.itemId === 'T7') {
    const w = await world(context, '非 owner 注销清理', { ownApp: true });
    const history = await historyFile(w, w.Ka, w.W);
    const before = await keyState(w, w.keys);
    const [beforePersonal] = await keyState(w, [w.personal]);

    // 1. 非 owner 注销清理：仅标记为 pendingLeave，保留自有应用、应用 Key 与个人 Key（交接确认前持续可用），且不阻塞 residualCheck。
    const result = await service(w, 'cancel');
    assert.equal(result.cleanup.ownerTeams, 0);
    assert.equal(result.residual.complete, true);
    assert.equal(await memberStatus(w), 'pendingLeave');
    assert.equal(await appOwner(w, w.V), w.c.actor('A').tmbId);
    await assertHandover(w, before, {});
    await assertPersonalState(w, beforePersonal, { disabled: false });
    await w.completion(w.personal, w.W, {
      uid: w.personal.tmbId,
      body: { appId: w.W, customUid: undefined }
    });
    await readFileByKey(w, history.file);
    await w.completion(w.Ka, w.W, { uid: w.label('cancel-pending-leave') });

    // 2. 团队管理员显式确认离开（action=confirmLeave）：先转应用再转应用 Key 并停用个人 Key，原应用 Key 与历史文件持续可用。
    const beforeConfirm = await keyState(w, w.keys);
    const [beforeConfirmPersonal] = await keyState(w, [w.personal]);
    await remove(w, { action: 'confirmLeave' });
    assert.equal(await appOwner(w, w.V), w.c.actor('owner').tmbId);
    await assertHandover(w, beforeConfirm, {
      [w.Ka.id]: w.c.actor('B').tmbId,
      [w.Kx.id]: w.c.actor('C').tmbId,
      [w.Kv.id]: w.c.actor('owner').tmbId
    });
    await assertPersonalState(w, beforeConfirmPersonal, { disabled: true });
    await personalDenied(w);
    await continued(w, w.Ka, w.W, history);

    // 3. owner 团队删除：自有团队内全部 Key 随团队删除回收，不向其他团队转移。
    const owned = await world(context, 'owner 团队删除');
    const ownerResult = await service(owned, 'cancel', { memberId: owned.c.actor('owner').tmbId });
    assert.equal(ownerResult.cleanup.ownerTeams, 1);
    assert.equal(ownerResult.residual.complete, true);
    await poll(
      async () =>
        assert.equal(
          await owned.db.collection('openapis').countDocuments({ teamId: owned.teamId }),
          0
        ),
      60000
    );
    return '非 owner 注销清理先转入 pendingLeave 且不阻塞残留检查，管理员确认离开后按应用 owner 交接并停用个人凭证；owner 团队删除回收全部 Key，不宣称覆盖完整注销等待链路';
  }
}

await runNodeCase(
  'FG-PERMISSION-TEAM-001',
  Object.fromEntries(Array.from({ length: 7 }, (_, index) => ['T' + (index + 1), execute]))
);
