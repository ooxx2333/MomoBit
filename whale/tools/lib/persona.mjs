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
/**
 * 核心人格的**当次**解析路径：允许进程内切换 BILI_WHALE_PERSONA（测试/多路径场景）。
 * 缓存与读取都用它，避免不同路径之间错误复用。
 */
export function corePath() {
  const override = process.env.BILI_WHALE_PERSONA
  return override ? path.resolve(override) : CORE_PATH
}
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
  const file = corePath()
  const text = read(file)
  return { path: file, text, exists: !!text.trim(), sha256: text ? sha(text) : '', bytes: text.length }
}

/** 核心人格缺失时抛错（明确失败，而不是拿旧文件顶替）。 */
export function requireCore() {
  const core = loadCore()
  if (!core.exists) {
    throw new PersonaError(
      'PERSONA_MISSING',
      '核心人格文件不存在或为空：' + core.path + '（请恢复该文件；旧版 feishu/persona.md 不会自动顶上，可用 `memory persona migrate` 显式迁移）',
      { path: core.path },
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
      throw new PersonaError('PERSONA_MISSING', '核心人格缺失，且没有可用的旧版 feishu/persona.md：' + core.path, { path: core.path })
    }
    parts.push(read(old.path).trim())
    legacy = true
    warnings.push('核心人格缺失，本次是显式 allowLegacy 读取旧版 feishu/persona.md（正常运行不会这样）')
  } else {
    throw new PersonaError(
      'PERSONA_MISSING',
      '核心人格文件不存在或为空：' + core.path + '（旧版 feishu/persona.md 不会自动回退）',
      { path: core.path },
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
  const target = corePath()
  const core = loadCore()
  if (core.exists) return { migrated: false, reason: 'core-exists', path: target }
  const legacy = legacyPersonas().find((p) => p.exists)
  if (!legacy) return { migrated: false, reason: 'no-legacy' }
  const text = read(legacy.path)
  if (!text.trim()) return { migrated: false, reason: 'legacy-empty' }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const backup = target + '.bak-' + Date.now()
  if (fs.existsSync(target)) fs.copyFileSync(target, backup)
  fs.writeFileSync(target, text, 'utf8')
  return { migrated: true, from: legacy.path, path: target, backup: fs.existsSync(backup) ? backup : '' }
}

/**
 * 带缓存的取人格（阶段 1.1 修复）：同一份文件在 mtime+size 不变时只真正读一次。
 * 缓存按「解析后的核心路径 + scene」隔离：不同账号/HOME/`BILI_WHALE_PERSONA` 不会错误复用。
 * 缺失核心人格时抛 PersonaError(PERSONA_MISSING) —— 所有投递子路径都走这里，不再有旁路。
 */
const personaCache = new Map()
const PERSONA_CACHE_MAX = 16

export function loadPersonaCached({ scene = 'bili' } = {}) {
  const file = corePath()
  const key = file + '|' + scene
  const sliceFile = path.join(SLICE_DIR, String(scene) + '.md')
  let sig = ''
  try {
    const st = fs.statSync(file)
    const sl = fs.existsSync(sliceFile) ? fs.statSync(sliceFile) : null
    sig = st.mtimeMs + ':' + st.size + '|' + (sl ? sl.mtimeMs + ':' + sl.size : 'none')
  } catch { sig = '' }
  const hit = personaCache.get(key)
  if (sig && hit && hit.sig === sig) return hit.text
  const loaded = loadPersona({ scene })
  personaCache.set(key, { sig, text: loaded.text })
  if (personaCache.size > PERSONA_CACHE_MAX) {
    const oldest = personaCache.keys().next().value
    personaCache.delete(oldest)
  }
  return loaded.text
}

/** 缓存诊断（测试/体检用）。 */
export function personaCacheInfo() {
  return { size: personaCache.size, keys: [...personaCache.keys()] }
}

/** 清缓存（测试用：模拟文件变化）。 */
export function resetPersonaCache() {
  personaCache.clear()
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
