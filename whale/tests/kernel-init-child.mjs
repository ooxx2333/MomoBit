// R5 子进程辅助：Kernel 共享初始化接入的测试用子进程（并发首建 / 持锁 / 失败观测）。
// 用法：
//   init <dir>                             初始化 + namespace + 自增一次 + 关闭（并发首建用）
//   hold-lock <dir> <exclusive|immediate>  持有写事务直到被杀；stdout 先行输出 {"locked":true}
//   expect-init-fail <dir>                 尝试初始化；无论成功失败都以单行 JSON 汇报后正常退出
// 只用顶层 import 与内建模块，不引入测试依赖。
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteKernel } from '../tools/lib/storage/sqlite-kernel.mjs'

const [mode, dir, extra] = process.argv.slice(2)
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n')

try {
  if (mode === 'init') {
    const k = createSqliteKernel({ dir, initialState: { count: 0 } })
    await k.tx(s => { s.count += 1 })
    k.close()
    emit({ ok: true })
  } else if (mode === 'hold-lock') {
    const dbFile = path.join(dir, 'momo.sqlite')
    const db = new DatabaseSync(dbFile)
    db.exec('PRAGMA busy_timeout = 0')
    db.exec(extra === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE')
    // 事务内周期性写同一行：既证明锁仍由本进程持有，也避免连接长时间空闲。
    // 事务永不提交，父进程 terminate 后未提交帧会被下一次打开丢弃。
    const tick = setInterval(() => {
      try { db.prepare("INSERT OR REPLACE INTO meta(fp, key, value) VALUES('default', 'hold.tick', ?)").run(String(Date.now())) } catch { /* 锁已丢或被杀前的竞态，忽略 */ }
    }, 250)
    tick.unref()
    emit({ locked: true })
    // 由父进程 terminate；60s 兜底，避免测试失败时留下永久进程。
    setTimeout(() => process.exit(0), 60000)
  } else if (mode === 'expect-init-fail') {
    try {
      const k = createSqliteKernel({ dir })
      k.close()
      emit({ ok: true })
    } catch (e) {
      emit({
        ok: false,
        code: e.code ?? null,
        stage: e.info?.stage ?? null,
        causeCode: e.info?.causeCode ?? null,
        cause: e.info?.cause ?? null,
        attempts: e.info?.attempts ?? null,
        elapsedMs: e.info?.elapsedMs ?? null,
        message: String(e.message ?? e),
      })
    }
  } else {
    emit({ ok: false, error: `unknown mode: ${mode}` })
    process.exitCode = 2
  }
} catch (e) {
  emit({ ok: false, error: String(e?.message || e) })
  process.exitCode = 1
}
