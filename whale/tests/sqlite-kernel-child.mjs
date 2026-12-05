// S2 子进程：inc = 事务内自增；kill = 事务内 SIGKILL 自己
import { createSqliteKernel } from '../tools/lib/storage/sqlite-kernel.mjs'
const [mode, dir] = process.argv.slice(2)
const k = createSqliteKernel({ dir, initialState: { count: 0 } })
if (mode === 'inc') {
  await k.tx(s => { s.count = (s.count || 0) + 1 })
  await k.close?.()
} else if (mode === 'kill') {
  await k.tx(async s => { s.count = 999 }, { afterMutate: async () => { process.kill(process.pid, 'SIGKILL') } })
}
