// 阶段 1：人格来源的唯一化（2026-12-05）
//
// 背景：此前存在三份人设文本 ——
//   · ~/.bili-ai/persona.md            （B站 版，每轮全文注入）
//   · ~/.bili-ai/memory/identity.md    （生成物，末尾又嵌了一份 persona 全文）
//   · <repo>/feishu/persona.md         （飞书 版，另一份手写文本）
// 结果是「同一个桃桃有三套说法」，且 identity.md 里那份是旧版。
//
// 本模块只做一件事：**确定哪一份是核心人格**，并把场景差异做成「切片」：
//   · 核心人格 = persona.md（可用 BILI_WHALE_PERSONA 覆盖）
//   · 场景切片 = ~/.bili-ai/personas/<scene>.md（可选，短，只写该场景的补充）
//   · 旧文件保留可读，但**不会被自动拼进提示词**（只在核心缺失时兜底，并标记 legacy）
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { HOME, personaPath } from './paths.mjs'

/** 核心人格文件（唯一来源）。 */
export const CORE_PATH = personaPath
/** 场景切片目录。 */
export const SLICE_DIR = path.join(HOME, '.bili-ai', 'personas')
/** 仓库根（whale/tools/lib → ../..）。 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function read(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/** 旧版人格文件（只用于兼容读取与体检，不参与拼装）。 */
export function legacyPersonas() {
  const candidates = [path.join(REPO_ROOT, 'feishu', 'persona.md')]
  return candidates.map((file) => ({ path: file, exists: fs.existsSync(file), bytes: read(file).length }))
}

/** 核心人格原文；缺失时返回空串（不静默拿旧文件顶替）。 */
export function loadCore() {
  const text = read(CORE_PATH)
  return { path: CORE_PATH, text, exists: !!text.trim(), sha256: text ? sha(text) : '', bytes: text.length }
}

/** 场景切片（可缺省）。 */
export function loadSlice(scene = 'bili') {
  const file = path.join(SLICE_DIR, String(scene) + '.md')
  const text = read(file)
  return { path: file, text, exists: !!text.trim(), bytes: text.length }
}

/**
 * 按场景取人格文本。
 * - scene='bili'（默认）：核心人格全文
 * - scene='feishu'：核心人格 + personas/feishu.md 切片（若有）
 * 核心缺失时：只有 feishu 场景允许用旧文件兜底，并打 legacy 标记。
 */
export function loadPersona({ scene = 'bili' } = {}) {
  const core = loadCore()
  const slice = loadSlice(scene)
  const warnings = []
  let legacy = false
  const parts = []
  if (core.exists) parts.push(core.text.trim())
  else if (scene === 'feishu') {
    const old = legacyPersonas().find((p) => p.exists)
    if (old) { parts.push(read(old.path).trim()); legacy = true; warnings.push('核心人格缺失，已临时回退到旧版 feishu/persona.md') }
  }
  if (slice.exists) parts.push(slice.text.trim())
  if (!parts.length) warnings.push('没有找到核心人格文件：' + CORE_PATH)
  return {
    scene,
    text: parts.join('\n\n---\n\n'),
    source: legacy ? 'legacy:feishu/persona.md' : (core.exists ? 'core:persona.md' : 'none'),
    legacy,
    core: { path: core.path, sha256: core.sha256, bytes: core.bytes },
    slice: { path: slice.path, exists: slice.exists, bytes: slice.bytes },
    warnings,
  }
}

/** 人格体检：给 `memory persona status` 用。 */
export function personaStatus() {
  const core = loadCore()
  const scenes = ['bili', 'feishu']
  return {
    core: { path: core.path, exists: core.exists, bytes: core.bytes, sha256: core.sha256 ? core.sha256.slice(0, 16) : '' },
    slices: scenes.map((scene) => { const s = loadSlice(scene); return { scene, path: s.path, exists: s.exists, bytes: s.bytes } }),
    legacy: legacyPersonas(),
    note: '核心人格 = persona.md；场景差异只写 personas/<scene>.md 切片；旧文件保留但不参与拼装。',
  }
}
