// S1-8：旧版（c21de62 的 life-store）与 Kernel 接线后实现，字节级对照
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1-legacy-'))
process.env.USERPROFILE = home; process.env.HOME = home; process.env.DSH_HOME = home
process.env.LOCALAPPDATA = path.join(home, 'LocalAppData')

// 用 git 导出旧版源文件（Buffer，避免编码污染），放在 tools/lib 下以便相对 import 解析
const legacyPath = path.join(process.cwd(), 'tools', 'lib', 'life-store.legacy.mjs')
const raw = execFileSync('git', ['show', 'c21de62:whale/tools/lib/life-store.mjs'], { maxBuffer: 8 << 20 })
fs.writeFileSync(legacyPath, raw)

try {
  const { createLifeStore: createCurrent } = await import('../tools/lib/life-store.mjs')
  const { createLifeStore: createLegacy } = await import('../tools/lib/life-store.legacy.mjs')

  const run = async (create, tag) => {
    const dsh = path.join(home, tag)
    fs.mkdirSync(dsh, { recursive: true })
    const store = create({ dshHome: dsh, account: 'acc', owner: 'own', now: () => 1700000000000 })
    await store.tx(s => { s.settings.probe = 1 })
    return {
      dir: store.dir,
      state: fs.readFileSync(path.join(store.dir, 'state.json'), 'utf8'),
      checkpoint: fs.readFileSync(path.join(store.dir, 'checkpoint.json'), 'utf8'),
    }
  }

  const legacy = await run(createLegacy, 'legacy')
  const current = await run(createCurrent, 'current')
  const sha = s => crypto.createHash('sha256').update(s).digest('hex')

  const diffs = []
  if (current.state !== legacy.state) diffs.push('STATE_BYTES_DIFF')
  if (current.checkpoint !== legacy.checkpoint) diffs.push('CHECKPOINT_BYTES_DIFF')
  if (diffs.length) {
    // 定位到字段级差异，便于判断是否真实兼容问题
    const a = JSON.parse(current.state); const b = JSON.parse(legacy.state)
    const cpA = JSON.parse(current.checkpoint); const cpB = JSON.parse(legacy.checkpoint)
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    const fieldDiffs = [...keys].filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    const cpDiffs = [...new Set([...Object.keys(cpA), ...Object.keys(cpB)])].filter(k => JSON.stringify(cpA[k]) !== JSON.stringify(cpB[k]))
    console.error('S1-8 DIFF', { diffs, stateFields: fieldDiffs, checkpointFields: cpDiffs, legacyDigest: cpB.digest, currentDigest: cpA.digest })
  }
  assert.deepEqual(diffs, [], 'S1-8 LEGACY_PARITY')
  assert.equal(sha(current.state), sha(legacy.state))
  assert.equal(sha(current.checkpoint), sha(legacy.checkpoint))
  console.log('S1-8 旧版/新版字节一致：state=' + sha(current.state).slice(0, 16))
} finally {
  fs.rmSync(legacyPath, { force: true })
  fs.rmSync(home, { recursive: true, force: true })
}
