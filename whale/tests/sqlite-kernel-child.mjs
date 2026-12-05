// S2 子进程诊断版：显式阶段标记，用于定位 SIGKILL 是否真的发生
import { createSqliteKernel } from '../tools/lib/storage/sqlite-kernel.mjs'
const mark = s => process.stderr.write(`[child] ${s}\n`)
const [mode, dir] = process.argv.slice(2)
mark(`CHILD_START mode=${mode} dir=${dir}`)
try {
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  mark('DB_OPENED')
  if (mode === 'inc') {
    await k.tx(s => { s.count = (s.count || 0) + 1 })
    mark('TX_COMMITTED')
    await k.close?.()
  } else if (mode === 'kill') {
    mark('TX_ENTERED')
    await k.tx(s => { s.count = 999; mark('MUTATOR_DONE') }, {
      afterMutate: async () => {
        mark('AFTER_MUTATE_ENTERED')
        try { process.kill(process.pid, 'SIGKILL'); mark('SIGKILL_SENT') }
        catch (e) { mark(`KILL_ERROR ${e?.code} ${e?.message}`); throw e }
      },
    })
    mark('TX_RETURNED (不应该到这里)')
  }
} catch (e) {
  mark(`CHILD_ERROR ${e?.code ?? '-'} ${e?.message ?? e}`)
  process.exitCode = 7
}
