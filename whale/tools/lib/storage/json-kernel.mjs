// 阶段 2.2 / M2-B / S1：JSON Kernel —— 持久化原语（第一批，尚未接线）
//
// 本文件只实现 M2B_STAGE1_KERNEL_PLAN.md §2 的 11 个原语（K1–K11）中
// 「与业务无关」的持久化能力，**不改动 life-store 的任何行为**：
//   - 目前没有任何模块 import 它，A–G 与现有测试不受影响。
//   - 下一步（S1 的第二提交）才把 life-store 的 read/tx/atomic/checkpoint/projection
//     改为委托这里，并按修订文档 §4 的 8 项验收。
//
// 设计约束（来自 c563df6 修订）：
//   1. tx 的 mutator 必须同步：返回 thenable 立即抛 TX_ASYNC_CALLBACK（不产生未处理 rejection）。
//   2. afterMutate 可以是 async（归档 IO），由 tx 等待其完成后再写 checkpoint / state。
//   3. afterCommit 在提交之后调用，返回值透传；「无变化」早退分支同样调用。
//   4. projectionOptional=false 时 state 写失败要抛；=true 时吞掉并继续返回。
//   5. 写入顺序：checkpoint 先于 state；两者都用 tmp + rename。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { acquireProcessLock } from '../process-lock.mjs'

const now = () => Date.now()
const id = () => crypto.randomUUID()
const str = (v, n = 4000) => String(v ?? '').slice(0, n)

export function digestOf(state) {
  return crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex')
}

// 与 life-persistence.mjs 的 atomicWriteJson 逐项对齐：
// 末尾 '\n'、0600 权限、fsync、tmp + rename、失败清理 tmp。
function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try {
    const fd = fs.openSync(tmp, 'w', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(value) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * @param {object} opts
 * @param {string} opts.dir           生活目录（state.json / checkpoint.json / archive/ 所在）
 * @param {string} opts.file          state.json 路径
 * @param {string} opts.checkpointFile checkpoint.json 路径
 * @param {() => object} opts.readState  读取并校验 state（当前由 life-store 提供）
 * @param {(state) => void} [opts.project] 写 state.md 投影
 */
export function createJsonKernel(opts) {
  const { dir, file, checkpointFile, readState, project, checkpointMeta = {} } = opts
  if (!dir || !file || typeof readState !== 'function') throw new Error('JSON_KERNEL_CONFIG_INVALID')

  const kernel = {
    // K1
    read: async () => readState(),
    // K2 —— 事务协调。锁重试与 life-store 一致：80 次、每次 50ms，
    // 每次重试前调用 checkOperation（业务预算检查），失败沿用原错误。
    async tx(mutator, { afterCommit = null, afterMutate = null, projectionOptional = false, checkOperation = null } = {}) {
      let release = null
      let lastError = null
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 50))
        if (checkOperation) checkOperation()
        try {
          release = await acquireProcessLock(file)
          lastError = null
          break
        } catch (e) {
          lastError = e
        }
      }
      if (!release) throw lastError ?? new Error('LOCK_UNAVAILABLE')
      try {
        // 旧 life-store.tx()：拿到锁后再校验一次预算（锁等待期间预算可能已耗尽）
        if (checkOperation) checkOperation()
        const state = readState()
        const before = JSON.stringify(state)
        const value = mutator(state)
        if (value && typeof value.then === 'function') {
          // 不能 await，否则会与「同步回调」契约冲突；也不留下未处理的 rejection。
          if (typeof value.catch === 'function') value.catch(() => {})
          throw new Error('TX_ASYNC_CALLBACK: tx 回调必须是同步函数')
        }
        if (afterMutate) await afterMutate(state)
        if (JSON.stringify(state) === before && fs.existsSync(checkpointFile)) {
          // 与旧 life-store.tx() 一致：业务数据无变化时，若兼容投影丢失/落后于权威状态，也要修复
          let projectionRevision
          try {
            projectionRevision = JSON.parse(fs.readFileSync(file, 'utf8')).revision
          } catch (e) {
            if (e.code !== 'ENOENT') throw e
          }
          if (projectionRevision !== state.revision) {
            try {
              atomicJson(file, state)
            } catch (e) {
              if (!projectionOptional) throw e
            }
          }
          return afterCommit ? afterCommit(value) : value
        }
        state.revision = (state.revision ?? 0) + 1
        atomicJson(checkpointFile, { schema: 1, ...checkpointMeta, digest: digestOf(state), state })
        try {
          atomicJson(file, state)
        } catch (e) {
          if (!projectionOptional) throw e
        }
        if (project) project(state)
        return afterCommit ? afterCommit(value) : value
      } finally {
        await release()
      }
    },
    // K3–K5
    now, id, str,
    // K6 —— 与 life-store 的归档写入逐字节一致：同一 atomicJson（末尾 \n），
    // digest 对**文件原始字节**计算（等于 life-archive.archiveDigest）。
    async archiveWrite(name, payload) {
      const target = path.join(dir, 'archive', String(name))
      atomicJson(target, payload)
      const raw = fs.readFileSync(target, 'utf8')
      return { name: String(name), path: target, digest: crypto.createHash('sha256').update(raw).digest('hex'), count: payload?.events?.length ?? 0 }
    },
    // K7
    async archiveRead(name) {
      const target = path.join(dir, 'archive', String(name))
      const body = fs.readFileSync(target, 'utf8')
      return { name: String(name), payload: JSON.parse(body), digest: crypto.createHash('sha256').update(body).digest('hex') }
    },
    // A-05（方案 2）：只读观察；JSON 无 DB 状态机 → status:null，不推断归档状态。
    async archiveInspect(name) {
      const key = String(name ?? '')
      const target = path.join(dir, 'archive', `${path.basename(key).replace(/\.json$/, '')}.json`)
      let fileExists = false
      let fileBytes = null
      let fileDigest = null
      try {
        const st = fs.statSync(target)
        if (st.isDirectory()) throw Object.assign(new Error(`是目录：${target}`), { code: 'EISDIR' })
        if (!st.isFile()) throw Object.assign(new Error(`不是普通文件：${target}`), { code: 'ENOTFILE' })
        const bytes = fs.readFileSync(target)
        fileExists = true
        fileBytes = bytes.length
        fileDigest = crypto.createHash('sha256').update(bytes).digest('hex')
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
          throw Object.assign(new Error(`归档文件不可读（${e.code ?? 'READ_FAILED'}）：${target}`), {
            code: 'ARCHIVE_READ_FAILED', causeCode: e.code ?? 'READ_FAILED', absPath: target,
          })
        }
      }
      return {
        status: null, archiveId: null, name: key, path: key, absPath: target,
        fileExists, fileBytes, fileDigest, expectedCount: null, indexedCount: null,
        attempt: 1, idsDigest: null, completed: null, legacy: true,
      }
    },
    // K8
    async checkpoint() {
      return fs.existsSync(checkpointFile) ? readJson(checkpointFile) : readState()
    },
    // K9
    lock: () => acquireProcessLock(file),
    // K10
    project: async state => { if (project) project(state) },
    // K11
    meta: () => ({ dir, file, checkpointFile }),
  }
  return kernel
}
