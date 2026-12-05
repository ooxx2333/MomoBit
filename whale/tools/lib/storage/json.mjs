// 阶段 2.2 / M1：JsonStorage —— 把现有 life-store 与 memory-api 包成 StoragePort。
//
// 语义承诺（M1 的验收核心）：**零语义变化**。
// 每个方法都只是转发到现有实现，返回值/异常/副作用与直接调用完全一致；
// 不做参数归一化、不做默认值填充、不做错误转换（除了未实现方法必须显式抛错）。

import { createLifeStore } from '../life-store.mjs'
import { StorageError } from './errors.mjs'
import {
  remember as rememberApi,
  context as contextApi,
  runtimeContext as runtimeContextApi,
  memoryStatus as memoryStatusApi,
  repairMemories as repairMemoriesApi,
} from '../memory-api.mjs'

const notImplemented = (name, note) => () => {
  throw new StorageError('STORAGE_NOT_IMPLEMENTED', `M1 未实现：${name}（${note}）`, { method: name })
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
    // 仅供审计与 Port 内部使用（例如跨进程锁、目录指纹）；业务代码不得读取。
    _life: store,

    events: {
      record: (kind, data, dedupKey) => store.record(kind, data, dedupKey),
      archive: () => store.archive(),
      allEvents: o => store.allEvents(o),
      search: (q, o) => store.search(q, o),
      rebuildIndex: () => store.rebuildIndex(),
    },

    memory: {
      remember: entry => rememberApi(entry, bound),
      runtimeContext: o => runtimeContextApi({ ...(o ?? {}), store }),
      context: o => contextApi({ ...(o ?? {}), store }),
      propose: input => store.propose(input),
      review: (id, action, o) => store.review(id, action, o),
      revoke: id => store.revoke(id),
      suppress: (id, value) => store.suppress(id, value),
      consolidate: input => store.consolidate(input),
      preferences: (candidate, scene, snapshot) => store.preferences(candidate, scene, snapshot),
      status: () => memoryStatusApi(store),
      // M1 显式未实现：修复动作属于运维通道，见设计 §7.5（非持久化），M4 再接。
      repair: notImplemented('memory.repair', '运维通道，M4 与 outbox 修复一起接'),
    },

    delivery: {
      reserve: request => store.reserve(request),
      settle: (token, o) => store.settle(token, o),
      recordDelivery: record => store.recordDelivery(record),
      recordScheduler: (kind, data) => store.recordScheduler(kind, data),
      recordVisibility: (receipt, result) => store.recordVisibility(receipt, result),
    },

    threads: {
      closeThread: (key, reason) => store.closeThread(key, reason),
      reviewWake: key => store.reviewWake(key),
      reopenThread: (key, eventId, o) => store.reopenThread(key, eventId, o),
    },

    activity: {
      beginActivity: () => store.beginActivity(),
      scheduleActivity: (trigger, dueAt) => store.scheduleActivity(trigger, dueAt),
      consumeActivity: leaseId => store.consumeActivity(leaseId),
      endActivity: leaseId => store.endActivity(leaseId),
    },

    agenda: {
      add: text => store.agendaAdd(text),
      done: (id, result) => store.agendaDone(id, result),
    },

    legacy: {
      bind: (name, visibility) => store.bindLegacy(name, visibility),
    },

    ops: {
      pause: value => store.pause(value),
      status: () => store.status(),
      export: () => store.export(),
      checkpointStatus: () => store.checkpointStatus(),
      replayCheck: () => store.replayCheck(),
      repair: notImplemented('ops.repair', '存储修复通道，M4 随 outbox/镜像修复一起接'),
    },
  }
}
