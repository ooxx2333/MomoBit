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
import {
  MEMORY_DIR, OWNER, STATE_MD,
  initIdentity, boot, readState, writeState, rememberFact, correctFact, effectiveFacts,
  appendDiary, appendTaskLog, listDiary, recall, rebuildIndex,
} from '../lib/memory.mjs'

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
      console.log(STATE_MD)
      if (!readState().updatedAt) console.log('（还没有状态，用 memory state --set lastWake=… 记录）')
    }
  } else if (cmd === 'remember') {
    const fact = flat('fact')
    if (!fact || fact === true) throw new Error('用法：memory remember --fact "…" [--source …] [--confidence low|mid|high] [--topic …]')
    const r = rememberFact({ fact, source: flat('source') ?? '对话', confidence: flat('confidence') ?? 'mid', topic: flat('topic') ?? '其他' })
    rebuildIndex()
    console.log(`已记住 [${r.id}]：${r.fact}`)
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
    console.log('用法: memory boot | init | state [--set k=v] | remember --fact … | correct --id … | log --task … --note … | diary --note … | recall <词> | index | owner | files')
    process.exit(2)
  }
} catch (e) {
  console.error('memory: ' + (e?.message ?? e))
  process.exit(1)
}
