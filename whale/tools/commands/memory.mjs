#!/usr/bin/env node
// 桃桃的长期记忆命令（2026-12-05）
//
// 用法：
//   node bili.mjs memory boot                       # 苏醒摘要（先看这个，不要读全部历史）
//   node bili.mjs memory init                       # 建立身份文件（已存在则跳过）
//   node bili.mjs memory state [--set k=v ...] [--json]   # 读/写当前状态
//   node bili.mjs memory remember --fact "…" [--source …] [--confidence mid] [--topic …]
//   node bili.mjs memory correct --id f003 --reason "…" --value "新事实"
//   node bili.mjs memory log --task bili-patrol --note "一句"
//   node bili.mjs memory diary [--note "…"] [--important] [--date YYYY-MM-DD] [--list]
//   node bili.mjs memory recall <关键词> [--limit 5]
//   node bili.mjs memory index                      # 重建记忆地图
//   node bili.mjs memory repair [--scan] [--since 7] [--dry] [--json]   # 补写未完成的镜像
import {
  MEMORY_DIR, OWNER, STATE_MD,
  initIdentity, boot, readState, writeState, rememberFact, correctFact, effectiveFacts,
  appendDiary, appendTaskLog, listDiary, recall, rebuildIndex, migrateIdentity, stateLines,
} from '../lib/memory.mjs'
import { remember as memoryRemember, context as memoryContext, memoryStatus, repairMemories } from '../lib/memory-api.mjs'
import { loadPersona, personaStatus, migrateLegacyPersona } from '../lib/persona.mjs'
import { lifeStore } from '../lib/life-runtime.mjs'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const flat = (n) => {
  const i = argv.indexOf(`--${n}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  return v === undefined || String(v).startsWith('--') ? true : v
}
const pos = argv.slice(1).filter((x) => !String(x).startsWith('--'))
const cmd = argv[0]

const kv = () => {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--set' && argv[i + 1]) {
      const [k, ...rest] = String(argv[i + 1]).split('=')
      if (k) out[k] = rest.join('=')
      i++
    }
  }
  return out
}

try {
  if (cmd === 'boot') {
    console.log(boot())
  } else if (cmd === 'init') {
    const r = initIdentity()
    rebuildIndex()
    console.log(r.created ? `已建立 ${r.path}` : `身份文件已存在：${r.path}`)
  } else if (cmd === 'state') {
    if (Object.keys(kv()).length) {
      const next = writeState(kv())
      console.log(JSON.stringify(next, null, 2))
    } else {
      // 阶段 1.1：权威 = state.json；投影（state.md）只作参考
      const state = readState()
      const lines = stateLines(state)
      console.log(lines.length ? lines.join('\n') : '（还没有状态，用 memory state --set lastWake=… 记录）')
      if (flag('json')) console.log(JSON.stringify(state, null, 2))
      if (flag('md')) console.log('\n--- state.md 投影 ---\n' + STATE_MD)
    }
  } else if (cmd === 'repair') {
    // 重建/扫描都需要事件库；拿不到时 repair 会明确报错，不会静默重建为空账本
    let store = null
    try { store = lifeStore() } catch { store = null }
    const r = repairMemories({
      store,
      scan: !flag('no-scan'),
      sinceDays: Number(flat('since') ?? 7) || 7,
      dry: flag('dry'),
      rebuildLedger: flag('rebuild-ledger'),
    })
    if (flag('json')) console.log(JSON.stringify(r, null, 2))
    else {
      if (r.corrupt) console.log(`⚠️ 账本损坏：${r.corrupt.error}；${flag('dry') ? 'dry-run 只报告，文件保持原样（未隔离）' : `已隔离到 ${r.corrupt.quarantinedTo || '(未隔离)'}`}`)
      if (r.rebuild) {
        const b = r.rebuild
        console.log(`账本重建（窗口 ${b.windowDays} 天，事件 ${b.events} 条）：可恢复 ${b.memory} 条 → 补写 ${b.completed.length} · 已存在镜像 ${b.alreadyMirrored.length} · 失败 ${b.failed.length}${b.dry ? '（dry-run，未写入）' : ''}`)
        if (b.ignored.length) console.log(`  ⚠️ 无记忆类型、无法恢复 ${b.ignored.length} 条：${b.ignored.slice(0, 8).join(', ')}${b.ignored.length > 8 ? ' …' : ''}`)
        if (b.outOfWindow.length) console.log(`  ⚠️ 窗口外、本次未处理 ${b.outOfWindow.length} 条：${b.outOfWindow.slice(0, 8).join(', ')}${b.outOfWindow.length > 8 ? ' …' : ''}`)
      }
      if (r.pruned?.length) console.log(`账本瘦身：清理 completed ${r.pruned.length} 条`)
      console.log(`镜像修复：补写 ${r.repaired.length} 条，失败 ${r.failed.length} 条，扫描 ${r.scanned} 条${r.dry ? '（dry-run，未写入）' : ''}`)
      for (const x of r.repaired) console.log(`  ✓ ${x.eventId} · ${x.kind} → ${x.target}`)
      for (const x of r.failed) console.log(`  ✗ ${x.eventId} · ${x.error}`)
      if (r.dry) console.log('（dry-run：账本、日记、MEMORY_INDEX.md 均未改动）')
    }
    if (r.failed.length) process.exit(1)
  } else if (cmd === 'remember') {
    const text = flat('text') ?? flat('fact')
    if (!text || text === true) throw new Error('用法：memory remember --kind fact|inference|pending|experience|important|task|style|correction --text "…" [--source 对话|bili|feishu] [--confidence low|mid|high] [--topic …] [--task …] [--id f003 --reason …]')
    const r = await memoryRemember({
      kind: flat('kind') ?? 'fact', text, source: flat('source'),
      confidence: flat('confidence'), topic: flat('topic'), task: flat('task'),
      id: flat('id'), reason: flat('reason'), scene: flat('scene'), dedupeKey: flat('dedupe'), force: flag('force'),
    })
    if (flag('json')) console.log(JSON.stringify(r, null, 2))
    else console.log(r.skipped
      ? `已存在，跳过重复写入（${r.dedupeKey}；镜像 ${r.mirror?.status || 'unknown'}）`
      : `已写入 [${r.id}] ${r.kind} · 镜像：${r.mirrors.map((m) => m.skipped ? m.target + '(已存在)' : m.target).join(' / ') || '仅事件流'}`)
  } else if (cmd === 'correct') {
    const id = flat('id'), reason = flat('reason'), value = flat('value')
    if (!id || !reason || !value) throw new Error('用法：memory correct --id f003 --reason "为什么改" --value "新的事实"')
    const r = correctFact({ id, reason, value })
    rebuildIndex()
    console.log(`已修正 ${r.corrected} → ${r.newId}（旧记录保留，标为「已被修正」）`)
  } else if (cmd === 'log') {
    const note = flat('note')
    if (!note || note === true) throw new Error('用法：memory log --task bili-patrol --note "一句"')
    const f = appendTaskLog({ task: flat('task') ?? 'bili-patrol', note })
    console.log(`已记任务日志：${f}`)
  } else if (cmd === 'diary') {
    if (flag('list')) {
      const list = listDiary()
      console.log(list.length ? list.join('\n') : '（还没有日记）')
    } else {
      const note = flat('note')
      if (!note || note === true) throw new Error('用法：memory diary --note "今天发生了什么" [--important] [--date YYYY-MM-DD]')
      const f = appendDiary({ note, important: flag('important'), date: flat('date') })
      console.log(`已写进 ${f}`)
    }
  } else if (cmd === 'recall') {
    const q = pos[0]
    if (!q) throw new Error('用法：memory recall <关键词>')
    const hits = recall(q, Number(flat('limit') ?? 5) || 5)
    if (!hits.length) console.log('（没有找到相关记忆）')
    else for (const h of hits) console.log(`${h.file}:${h.line}  ${h.text}`)
  } else if (cmd === 'context') {
    const r = memoryContext({ scene: flat('scene') ?? 'wake', query: flat('query') ?? pos[0] ?? '', budget: Number(flat('budget') ?? 1200) })
    console.log(flag('json') ? JSON.stringify(r, null, 2) : r.text)
  } else if (cmd === 'persona') {
    const sub = pos[0] ?? 'status'
    if (sub === 'show') {
      const p = loadPersona({ scene: flat('scene') })
      console.log(p.text)
    } else if (sub === 'migrate') {
      const r = migrateLegacyPersona()
      console.log(r.migrated
        ? `已把旧版人格迁移成核心：${r.path}（来源 ${r.from}${r.backup ? '，备份 ' + r.backup : ''}）`
        : `未迁移（${r.reason || 'unknown'}）；核心已存在时不会覆盖`)
    } else {
      console.log(JSON.stringify(personaStatus(), null, 2))
    }
  } else if (cmd === 'migrate') {
    const r = migrateIdentity()
    console.log(r.migrated ? `已迁移旧身份文件，备份：${r.backup}` : '身份文件已是新版，无需迁移')
  } else if (cmd === 'status') {
    console.log(JSON.stringify(memoryStatus(), null, 2))
  } else if (cmd === 'index') {
    console.log(`记忆地图已重建：${rebuildIndex()}`)
  } else if (cmd === 'owner') {
    const lines = effectiveFacts(50)
    console.log(lines.length ? lines.join('\n') : '（还没有主人档案）')
    console.log('文件：' + OWNER)
  } else if (cmd === 'files') {
    console.log('记忆目录：' + MEMORY_DIR)
    console.log('  identity.md  owner.md  state.md  index.md')
    console.log('  diary/  tasks/')
  } else {
    console.log('用法: memory boot | init | migrate | status | state [--set k=v] | remember --kind … --text … | context [--scene wake] [--query 词] [--budget 1200] | persona [show] | correct --id … | log --task … --note … | diary --note … | recall <词> | index | owner | files')
    process.exit(2)
  }
} catch (e) {
  console.error('memory: ' + (e?.message ?? e))
  process.exit(1)
}
