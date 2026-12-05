// 阶段 2.2 / M1：StoragePort 错误契约
//
// 所有 Port 实现抛出的错误都必须是 StorageError（或携带 code 的既有 Error 被包装）。
// code 是契约的一部分：调用方可以按 code 分支，但不得依赖 message 文案。

export const STORAGE_ERROR_CODES = [
  'STORAGE_PORT_INCOMPLETE', // 实现缺少契约要求的方法
  'STORAGE_UNKNOWN_ENGINE',  // openStorage 收到未知 engine
  'STORAGE_NOT_IMPLEMENTED', // 该 Port 方法在 M1 阶段刻意未实现（必须显式，不允许静默降级）
  'STORAGE_INVALID_ARGUMENT',// 参数不合法（例如空 kind）
  'STORAGE_READ_FAILED',     // 读取失败且无法解释为「空数据」
  'STORAGE_WRITE_FAILED',    // 写入失败（底层错误在 cause 里）
  'STORAGE_LOCK_TIMEOUT',    // 跨进程锁等待超时
  'STORAGE_CORRUPT',         // 持久化数据损坏（不得静默当成空）
]

export class StorageError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'StorageError'
    this.code = code
    this.detail = detail
  }
}

export const isStorageError = e => e instanceof StorageError

export function asStorageError(e, code, message) {
  if (e instanceof StorageError) return e
  const err = new StorageError(code, message || e?.message || String(e), { cause: e?.message })
  return err
}
