// A 阶段归档状态机：真实子进程辅助（并发首建 / SIGKILL）。
import fs from 'node:fs'
import path from 'node:path'
import { eventHash } from '../tools/lib/sqlite/hash.mjs'
import { createSqliteKernel } from '../tools/lib/storage/sqlite-kernel.mjs'

const [mode, dir, ...rest] = process.argv.slice(2)
const fp = 'default'
const seed = (db, ids) => {
  const now = 1700000000000
  for (const [i, id] of ids.entries()) {
    const ev = { id, fp, at: now + i, kind: 'test', text: id }
    const h = eventHash(ev)
    db.prepare('INSERT OR IGNORE INTO events(id, fp, at, kind, text, hash) VALUES(?,?,?,?,?,?)').run(id, fp, now + i, 'test', id, h)
  }
}

const k = createSqliteKernel({ dir, initialState: { count: 0 } })
const db = k._raw

if (mode === 'prepare') {
  const tag = String(rest[0] ?? 'x')
  const ids = [`${tag}-a`, `${tag}-b`]
  seed(db, ids)
  const res = await k.archivePrepare({ ids, name: `arc-${tag}` })
  process.stdout.write(JSON.stringify(res) + '\n')
  k.close()
} else if (mode === 'prepare-hold') {
  const ids = ['kill-a', 'kill-b']
  seed(db, ids)
  const res = await k.archivePrepare({ ids, name: 'arc-kill' })
  fs.writeFileSync(path.join(dir, 'ready.json'), JSON.stringify(res))
  // 保活：让 SIGKILL 一定发生在 prepare 之后；不做任何写入。
  setInterval(() => {}, 1000)
} else {
  process.stderr.write(`unknown mode ${mode}\n`)
  process.exit(2)
}
