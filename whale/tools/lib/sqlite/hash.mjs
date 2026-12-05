/**
 * 事件哈希契约（阶段 2 · SQLite Storage Adapter）
 *
 * 规则（对应第六轮审查 P1）：
 *  1. 哈希覆盖「完整事件对象」，不只是 text：id / fp / seq / at / kind / text / title / dedupeKey / data。
 *  2. 序列化是确定性的：对象键递归排序，数组保序，UTF-8。
 *  3. events.hash 已存在时必须先验证；不存在时按本规则补算。
 *  4. 归档文件写完后，逐条重算并与 archive_items.event_hash 比较。
 */
import { createHash } from 'node:crypto';

/** 递归按键名排序后的稳定 JSON（对象键序不敏感、数组保序）。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 事件对象（数据库行或文件里的对象）→ 规范哈希。 */
export function eventHash(event) {
  const payload = {
    id: event.id,
    fp: event.fp ?? null,
    seq: event.seq ?? null,
    at: event.at ?? null,
    kind: event.kind ?? null,
    text: event.text ?? '',
    title: event.title ?? null,
    dedupeKey: event.dedupeKey ?? event.dedupe_key ?? null,
    data: typeof event.data === 'string' ? safeParse(event.data) : event.data ?? null,
  };
  return sha256Hex(canonicalJson(payload));
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 返回可用的哈希与来源：
 *  - stored 存在且验证通过 → { hash, source: 'stored' }
 *  - stored 不存在 → 补算 { hash, source: 'computed' }
 *  - stored 存在但不符 → 抛 HASH_MISMATCH（不允许静默覆盖）
 */
export function resolveEventHash(event) {
  const computed = eventHash(event);
  const stored = event.hash ?? null;
  if (!stored) return { hash: computed, source: 'computed' };
  if (String(stored).toLowerCase() !== computed) {
    const err = new Error(`事件的 hash 与内容不符（事件 ${event.id}）：stored=${stored}`);
    err.code = 'HASH_MISMATCH';
    err.eventId = event.id;
    throw err;
  }
  return { hash: computed, source: 'stored' };
}

/** 清单的 ids_digest：排序后的 id 列表再哈希。 */
export function idsDigest(ids) {
  return sha256Hex([...ids].map(String).sort().join('\n'));
}
