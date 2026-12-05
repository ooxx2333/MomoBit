// 阶段 2.2 / M1（修订 2）：JsonStorage —— 把现有 life-store 与 memory-api 包成 StoragePort。
//
// 语义承诺：
//   1. **零语义变化**：返回值/异常/副作用与直接调用一致；不做参数归一化与默认值填充。
//   2. **统一 Promise 契约**：所有公开方法都是 async，同步的 life-store 方法在 Port 层包成 Promise。
//   3. 未实现方法以 Promise rejection 形式抛 STORAGE_NOT_IMPLEMENTED。
//   4. `_life` 仅供 Port 内部与审计（跨进程锁、目录指纹），业务代码读取即判旁路。

import { createLifeStore } from '../life-store.mjs'
import { StorageError } from './errors.mjs'
import {
  remember as rememberApi,
  context as contextApi,
  runtimeContext as runtimeContextApi,
  memoryStatus as memoryStatusApi,
} from '../memory-api.mjs'

const notImplemented = name => async () => {
  throw new StorageError('STORAGE_NOT_IMPLEMENTED', `M1 未实现：${name}`, { method: name })
}

/**
 * @param {object} opts 与 openStorage 相同；`life` 可注入已构造实例（测试/迁移期）
 */
export function createJsonStorage(opts = {}) {
  const { cfg = null, dshHome, account, owner, life } = opts
  const store = life ?? createLifeStore({
    ...(dshHome ? { dshHome } : {}),
    ...(account ? { account: String(account) } : cfg?.self?.mid ? { account: String(cfg.self.mid) } : {}),
    ...(owner ? { owner: String(owner) } : cfg?.owner?.mid ? { owner: String(cfg.owner.mid) } : {}),
    ...(cfg?.owner?.name ? { ownerName: cfg.owner.name } : {}),
    ...(cfg ? { fullConfig: cfg } : {}),
  })

  const bound = { store }

  return {
    engine: 'json',
    // 仅供审计与 Port 内部使用；业务代码不得读取（审计规则见 docs/phase22/M1_STORAGE_PORT.md）。
    _life: store,

    events: {
      record: async (kind, data, dedupKey) => store.record(kind, data, dedupKey),
      search: async (q, o) => store.search(q, o),
      allEvents: async o => store.allEvents(o),
      sources: async ids => store.sources(ids),
      archive: async () => store.archive(),
      rebuildIndex: async () => store.rebuildIndex(),
    },

    // 运行时记忆读取的唯一入口（设计 §4.5 独立命名空间）。
    context: {
      captureContext: async (taskId, query, scene, sessionId, o) => store.captureContext(taskId, query, scene, sessionId, o),
      compileSnapshot: async (s, query, scene, options) => store.compileSnapshot(s, query, scene, options),
      contextSnapshot: async (query, scene, options) => store.contextSnapshot(query, scene, options),
      context: async (query, scene) => store.context(query, scene),
      reader: async scene => store.reader(scene),
    },

    memory: {
      remember: async entry => rememberApi(entry, bound),
      runtimeContext: async o => runtimeContextApi({ ...(o ?? {}), store }),
      context: async o => contextApi({ ...(o ?? {}), store }),
      propose: async input => store.propose(input),
      review: async (id, action, o) => store.review(id, action, o),
      revoke: async id => store.revoke(id),
      suppress: async (id, value) => store.suppress(id, value),
      consolidate: async input => store.consolidate(input),
      preferences: async (candidate, scene, snapshot) => store.preferences(candidate, scene, snapshot),
      status: async () => memoryStatusApi(store),
      repair: notImplemented('memory.repair'),
    },

    delivery: {
      recordDelivery: async record => store.recordDelivery(record),
      recordScheduler: async (kind, data) => store.recordScheduler(kind, data),
      recordVisibility: async (receipt, result) => store.recordVisibility(receipt, result),
      check: async request => store.check(request),
      reserve: async request => store.reserve(request),
      settle: async (token, o) => store.settle(token, o),
    },

    threads: {
      closeThread: async (key, reason) => store.closeThread(key, reason),
      reviewWake: async key => store.reviewWake(key),
      reopenThread: async (key, eventId, o) => store.reopenThread(key, eventId, o),
    },

    activity: {
      beginActivity: async () => store.beginActivity(),
      consumeActivity: async leaseId => store.consumeActivity(leaseId),
      endActivity: async leaseId => store.endActivity(leaseId),
      scheduleActivity: async (trigger, dueAt) => store.scheduleActivity(trigger, dueAt),
      beginScheduledActivity: async () => store.beginScheduledActivity(),
      finishScheduledActivity: async (activityId, delivered) => store.finishScheduledActivity(activityId, delivered),
    },

    agenda: {
      add: async text => store.agendaAdd(text),
      done: async (id, result) => store.agendaDone(id, result),
    },

    legacy: {
      bind: async (name, visibility) => store.bindLegacy(name, visibility),
      legacyRecall: async (scene, query) => store.legacyRecall(scene, query),
      legacySource: async (scene, ref) => store.legacySource(scene, ref),
    },

    ops: {
      pause: async value => store.pause(value),
      status: async () => store.status(),
      export: async () => store.export(),
      checkpointStatus: async () => store.checkpointStatus(),
      replayCheck: async () => store.replayCheck(),
      repair: notImplemented('ops.repair'),
    },
  }
}
