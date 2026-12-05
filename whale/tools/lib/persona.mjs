// 阶段 1：人格来源的唯一化（2026-12-05）
// 阶段 1.1：核心人格缺失时**明确失败**，不再静默回退旧文件。
//
// 事实（阶段 1.1 审查）：
//   · 核心人格 = ~/.bili-ai/persona.md（可用 BILI_WHALE_PERSONA 覆盖）
//   · 场景切片 = ~/.bili-ai/personas/<scene>.md（可选，只写该场景的补充）
//   · feishu/persona.md 是旧版，保留为 legacy：**不参与正常运行**，只在显式 migrate 时被复制成核心
//   · identity.md 是身份摘要（不含人格全文），persona 全文只从核心读一次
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
/** 旧版人格候选（whale/feishu 是历史位置；momobit-repo/feishu 是当前仓库里的位置）。 */
const LEGACY_CANDIDATES = [
  path.join(REPO_ROOT, 'feishu', 'persona.md'),
  path.resolve(REPO_ROOT, '..', 'feishu', 'persona.md'),
]
/** 旧版人格（legacy，仅保留与迁移用）。 */
export const LEGACY_FEISHU = LEGACY_CANDIDATES[0]

export class PersonaError extends Error {
  constructor(code, message, extra = {}) {
    super(code + ': ' + message)
    this.name = 'PersonaError'
    this.code = code
    Object.assign(this, extra)
  }
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

/** 旧版人格文件清单（只用于体检与迁移，不参与拼装）。 */
export function legacyPersonas() {
  return LEGACY_CANDIDATES.map((file) => ({ path: file, exists: fs.existsSync(file), bytes: read(file).length }))
}

export function loadCore() {
  const text = read(CORE_PATH)
  return { path: CORE_PATH, text, exists: !!text.trim(), sha256: text ? sha(text) : '', bytes: text.length }
}

/** 核心人格缺失时抛错（明确失败，而不是拿旧文件顶替）。 */
export function requireCore() {
  const core = loadCore()
  if (!core.exists) {
    throw new PersonaError(
      'PERSONA_MISSING',
      '核心人格文件不存在或为空：' + CORE_PATH + '（请恢复该文件；旧版 feishu/persona.md 不会自动顶上，可用 `memory persona migrate` 显式迁移）',
      { path: CORE_PATH },
    )
  }
  return core
}

export function loadSlice(scene = 'bili') {
  const file = path.join(SLICE_DIR, String(scene) + '.md')
  const text = read(file)
  return { path: file, text, exists: !!text.trim(), bytes: text.length }
}

/**
 * 按场景取人格文本。
 * @param {object} opts
 *   scene: 'bili'（默认，B站）| 'feishu' | 其他场景名（读 personas/<scene>.md）
 *   allowLegacy: 仅测试/迁移工具可以用 true 显式读取旧文件；正常运行必须为 false
 */
export function loadPersona({ scene = 'bili', allowLegacy = false } = {}) {
  const core = loadCore()
  const slice = loadSlice(scene)
  const warnings = []
  let legacy = false
  const parts = []
  if (core.exists) {
    parts.push(core.text.trim())
  } else if (allowLegacy && scene === 'feishu') {
    const old = legacyPersonas().find((p) => p.exists)
    if (!old) {
      throw new PersonaError('PERSONA_MISSING', '核心人格缺失，且没有可用的旧版 feishu/persona.md：' + CORE_PATH, { path: CORE_PATH })
    }
    parts.push(read(old.path).trim())
    legacy = true
    warnings.push('核心人格缺失，本次是显式 allowLegacy 读取旧版 feishu/persona.md（正常运行不会这样）')
  } else {
    throw new PersonaError(
      'PERSONA_MISSING',
      '核心人格文件不存在或为空：' + CORE_PATH + '（旧版 feishu/persona.md 不会自动回退）',
      { path: CORE_PATH },
    )
  }
  if (slice.exists) parts.push(slice.text.trim())
  return {
    scene,
    text: parts.join('\n\n---\n\n'),
    source: legacy ? 'legacy:feishu/persona.md' : 'core:persona.md',
    legacy,
    core: { path: core.path, sha256: core.sha256, bytes: core.bytes },
    slice: { path: slice.path, exists: slice.exists, bytes: slice.bytes },
    warnings,
  }
}

/**
 * 显式迁移：核心人格缺失时，把旧版 feishu/persona.md 复制成核心人格。
 * 不覆盖已有核心；不删除旧文件；返回备份路径。
 */
export function migrateLegacyPersona() {
  const core = loadCore()
  if (core.exists) return { migrated: false, reason: 'core-exists', path: CORE_PATH }
  const legacy = legacyPersonas().find((p) => p.exists)
  if (!legacy) return { migrated: false, reason: 'no-legacy' }
  const text = read(legacy.path)
  if (!text.trim()) return { migrated: false, reason: 'legacy-empty' }
  fs.mkdirSync(path.dirname(CORE_PATH), { recursive: true })
  const backup = CORE_PATH + '.bak-' + Date.now()
  if (fs.existsSync(CORE_PATH)) fs.copyFileSync(CORE_PATH, backup)
  fs.writeFileSync(CORE_PATH, text, 'utf8')
  return { migrated: true, from: legacy.path, path: CORE_PATH, backup: fs.existsSync(backup) ? backup : '' }
}

/**
 * 带缓存的取人格（阶段 1.1 修复）：同一份文件在 mtime+size 不变时只真正读一次。
 * 缺失核心人格时抛 PersonaError(PERSONA_MISSING) —— 所有投递子路径都走这里，不再有旁路。
 */
let personaCache = { sig: '', text: '' }
export function loadPersonaCached({ scene = 'bili' } = {}) {
  let sig = ''
  try {
    const st = fs.statSync(CORE_PATH)
    sig = st.mtimeMs + ':' + st.size
  } catch { sig = '' }
  if (sig && personaCache.sig === sig && personaCache.scene === scene) return personaCache.text
  const loaded = loadPersona({ scene })
  personaCache = { sig, scene, text: loaded.text }
  return loaded.text
}

/** 清缓存（测试用：模拟文件变化）。 */
export function resetPersonaCache() {
  personaCache = { sig: '', scene: '', text: '' }
}

/** 人格体检：给 `memory persona` 用。 */
export function personaStatus() {
  const core = loadCore()
  const scenes = ['bili', 'feishu']
  let error = ''
  try { requireCore() } catch (e) { error = e.code + ': ' + e.message }
  return {
    core: { path: core.path, exists: core.exists, bytes: core.bytes, sha256: core.sha256 ? core.sha256.slice(0, 16) : '' },
    slices: scenes.map((scene) => { const s = loadSlice(scene); return { scene, path: s.path, exists: s.exists, bytes: s.bytes } }),
    legacy: legacyPersonas(),
    error,
    note: '核心人格 = persona.md；场景差异只写 personas/<scene>.md 切片；旧文件保留但正常运行不参与拼装，缺失核心会明确报错。',
  }
}
