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
} else if (mode === 'prepare-barrier') {
  const tag = String(rest[0] ?? 'x')
  const ids = [`${tag}-a`, `${tag}-b`]
  // 真实多进程起跑 barrier：先报到，等父进程写 go 文件后一起进入 prepare。
  fs.writeFileSync(path.join(dir, `started-${tag}`), '1')
  const go = path.join(dir, 'go')
  while (!fs.existsSync(go)) await new Promise(r => setTimeout(r, 10))
  seed(db, ids)
  const res = await k.archivePrepare({ ids, name: `arc-${tag}` })
  process.stdout.write(JSON.stringify(res) + '\n')
  k.close()
} else if (mode === 'prepare-same-barrier') {
  const tag = String(rest[0] ?? 'x')
  const archiveId = String(rest[1] ?? '')
  const ids = Array.from({ length: 20 }, (_, i) => `same-${i}`)
  // 两段真实 barrier：全部进程先报到；父进程放行 seed；全部 seed 完成后再统一放行 prepare。
  fs.writeFileSync(path.join(dir, `started-${tag}`), '1')
  while (!fs.existsSync(path.join(dir, 'go-seed'))) await new Promise(r => setTimeout(r, 10))
  seed(db, ids)
  fs.writeFileSync(path.join(dir, `seeded-${tag}`), '1')
  while (!fs.existsSync(path.join(dir, 'go-prepare'))) await new Promise(r => setTimeout(r, 10))
  const res = await k.archivePrepare({ archiveId, ids })
  process.stdout.write(JSON.stringify(res) + '\n')
  k.close()
} else if (mode === 'prepare-claim-barrier') {
  const tag = String(rest[0] ?? 'x')
  const archiveId = String(rest[1] ?? '')
  const ids = Array.from({ length: 20 }, (_, i) => `same-${i}`)
  fs.writeFileSync(path.join(dir, `started-${tag}`), '1')
  while (!fs.existsSync(path.join(dir, 'go-seed'))) await new Promise(r => setTimeout(r, 10))
  seed(db, ids)
  fs.writeFileSync(path.join(dir, `seeded-${tag}`), '1')
  while (!fs.existsSync(path.join(dir, 'go-prepare'))) await new Promise(r => setTimeout(r, 10))
  try {
    const res = await k.archivePrepare({ archiveId, ids })
    process.stdout.write(JSON.stringify({ ok: true, res }) + '\n')
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, code: e.code ?? null, eventId: e.info?.eventId ?? null, message: e.message }) + '\n')
  }
  k.close()
} else if (mode === 'prepare-fail') {
  const explicitName = String(rest[0] ?? 'arc-fail-explicit')
  try {
    await k.archivePrepare({ ids: ['missing-event'], name: explicitName })
    process.stderr.write('unexpected success\n')
    process.exit(3)
  } catch (e) {
    process.stderr.write(`${e.code ?? 'ERR'}: ${e.message}\n`)
    process.exit(1)
  }
} else if (mode === 'prepare-hold') {
  const ids = ['kill-a', 'kill-b']
  seed(db, ids)
  const res = await k.archivePrepare({ ids, name: 'arc-kill' })
  fs.writeFileSync(path.join(dir, 'ready.json'), JSON.stringify(res))
  // 保活：让 SIGKILL 一定发生在 COMMIT 之后；不做任何写入。
  setInterval(() => {}, 1000)
} else if (mode === 'prepare-commit-hold') {
  const ids = ['kill-a', 'kill-b']
  seed(db, ids)
  const orig = db.exec.bind(db)
  db.exec = function (sql) {
    if (/^COMMIT/i.test(String(sql).trim())) {
      fs.writeFileSync(path.join(dir, 'ready-commit.json'), '1')
      // 卡在 COMMIT 之前，让父进程在事务未提交时 SIGKILL。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
    }
    return orig(sql)
  }
  await k.archivePrepare({ ids, name: 'arc-kill' })
  process.stderr.write('unexpected commit completion\n')
  process.exit(3)
} else {
  process.stderr.write(`unknown mode ${mode}\n`)
  process.exit(2)
}
