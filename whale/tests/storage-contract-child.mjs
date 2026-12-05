// StoragePort 契约子进程：在独立 HOME 下跑同一套操作，输出归一化 JSON。
// 用法：node storage-contract-child.mjs <legacy|port> <userHome> <dshHome>
import fs from 'node:fs'
import path from 'node:path'

const [mode, userHome, dshHome] = process.argv.slice(2)
process.env.USERPROFILE = userHome
process.env.HOME = userHome
process.env.DSH_HOME = dshHome

const { createLifeStore } = await import('../tools/lib/life-store.mjs')
const { openStorage } = await import('../tools/lib/storage/port.mjs')
const memoryApi = await import('../tools/lib/memory-api.mjs')

const cfg = { self: { mid: 3707067730758349, name: 'Momobit' }, owner: { mid: 3469668, name: 'Xsxasa' } }
const usePort = mode === 'port'

const life = createLifeStore({ dshHome, account: String(cfg.self.mid), owner: String(cfg.owner.mid), ownerName: cfg.owner.name, fullConfig: cfg })
const s = usePort ? openStorage({ engine: 'json', life, cfg }) : null
const api = usePort
  ? { record: (...a) => s.events.record(...a), remember: e => s.memory.remember(e), context: o => s.memory.context(o), status: () => s.ops.status(), allEvents: o => s.events.allEvents(o), search: (q, o) => s.events.search(q, o), archive: () => s.events.archive() }
  : { record: (...a) => life.record(...a), remember: e => memoryApi.remember(e, { store: life }), context: o => memoryApi.context({ ...o, store: life }), status: () => life.status(), allEvents: o => life.allEvents(o), search: (q, o) => life.search(q, o), archive: () => life.archive() }

const out = {}
out.ev1 = await api.record('observed', { text: '契约：第一次观察', source: 'test' }, 'contract-1')
out.ev2 = await api.record('observed', { text: '契约：第二次观察', source: 'test' }, 'contract-1') // 同 dedupKey → 命中原事件
out.remember = await api.remember({ kind: 'fact', text: '主人喜欢猫', source: 'test', confidence: 'high' })
out.ctx = await api.context({ scene: 'wake', query: '猫' })
const st = await api.status()
out.counts = { events: st.events, archives: st.archives, memories: (st.memories || []).length }
out.allEvents = (await api.allEvents({ archives: true })).length
out.search = (await api.search('契约', { limit: 5 })).length
out.archived = await api.archive()

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const text = JSON.stringify(out)
  .replace(UUID, '<id>')
  .replace(/\b1[6-9]\d{11}\b/g, '<ts>')
  .replace(/\b2[0-9]\d{11}\b/g, '<ts>')
  .replace(/(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}/g, '$1 <hh:mm>')
process.stdout.write(text)
fs.mkdirSync(path.dirname(dshHome), { recursive: true })
