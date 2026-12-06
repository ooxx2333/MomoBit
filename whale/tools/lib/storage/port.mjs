// 阶段 2.2 / M1（修订 2）：StoragePort —— 唯一构造入口与接口契约
//
// 设计依据：docs/phase22/RUNTIME_INTEGRATION_DESIGN.md（v3, c14b330）§4.5。
// 本文件只定义「入口 + 形状断言 + 错误契约」，不含任何实现。
//
// 约定（M1 修订 2 起对所有实现生效）：
//   1. 调用方只能通过 openStorage() 拿到实例；不得自己 new 实现、不得直接 import life-store。
//   2. **所有公开方法都返回 Promise**（批准的接口契约）。同步的 life-store 方法由实现层包装；
//      原本异步的方法（memory.remember / memory.runtimeContext / context.captureContext）保持异步。
//   3. 方法参数与返回值与现有 life-store / memory-api 一一对应，M1 不做任何语义转换。
//   4. 未实现的方法必须以 Promise rejection 抛 STORAGE_NOT_IMPLEMENTED（带 method），
//      不允许返回空值、默认值或静默降级。

import { StorageError } from './errors.mjs'
import { createJsonStorage } from './json.mjs'

// 完整接口清单（严格对齐设计 §4.5）。新增方法必须先改设计文档再改这里。
export const PORT_METHODS = {
  events: ['record', 'search', 'allEvents', 'sources', 'archive', 'archiveInspect', 'rebuildIndex'],
  context: ['captureContext', 'compileSnapshot', 'contextSnapshot', 'context', 'reader'],
  memory: ['remember', 'runtimeContext', 'context', 'propose', 'review', 'revoke', 'suppress',
    'consolidate', 'preferences', 'status', 'repair'],
  delivery: ['recordDelivery', 'recordScheduler', 'recordVisibility', 'check', 'reserve', 'settle'],
  threads: ['closeThread', 'reviewWake', 'reopenThread'],
  activity: ['beginActivity', 'consumeActivity', 'endActivity', 'scheduleActivity',
    'beginScheduledActivity', 'finishScheduledActivity'],
  agenda: ['add', 'done'],
  legacy: ['bind', 'legacyRecall', 'legacySource'],
  ops: ['checkpointStatus', 'replayCheck', 'export', 'status', 'pause', 'repair'],
}

// 设计 §4.5 明确「不进 Port」的装配方法：由 openStorage 内部完成，不做持久化原语。
export const NOT_IN_PORT = ['attachAffect', 'attachDiary', 'attachDynamicMemory', 'attachCognition']

export function assertPortShape(store, engine = 'unknown') {
  const missing = []
  for (const [ns, methods] of Object.entries(PORT_METHODS)) {
    if (!store?.[ns]) { missing.push(`${ns}.*`); continue }
    for (const m of methods) if (typeof store[ns][m] !== 'function') missing.push(`${ns}.${m}`)
  }
  if (missing.length) {
    throw new StorageError('STORAGE_PORT_INCOMPLETE',
      `${engine} 实现缺少契约方法：${missing.join(', ')}`, { engine, missing })
  }
  return store
}

/**
 * 唯一构造入口。
 * @param {object} opts
 * @param {'json'} [opts.engine='json'] json = 现有 JSON 实现（M1 唯一可用值）
 * @param {object} [opts.cfg] 完整配置（含 self/owner，用于 life 目录指纹）
 * @param {string} [opts.dshHome] 覆盖 DSH_HOME（测试用）
 * @param {string} [opts.account] / [opts.owner] 覆盖账号与主人 uid（测试用）
 * @param {object} [opts.life] 注入已构造的 life store（仅测试/迁移期使用，业务不得传）
 */
export function openStorage(opts = {}) {
  const engine = opts.engine ?? 'json'
  if (engine === 'json') return assertPortShape(createJsonStorage(opts), engine)
  throw new StorageError('STORAGE_UNKNOWN_ENGINE', `未知存储引擎：${engine}`, { engine })
}
