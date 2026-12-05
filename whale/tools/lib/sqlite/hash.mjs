/**
 * 事件哈希契约（阶段 2 · SQLite Storage Adapter）
 *
 * 规则（对应第六轮审查 P1）：
 *  1. 哈希覆盖「完整事件对象」，不只是 text：id / fp / seq / at / kind / text / title / dedupeKey / data。
 *  2. 序列化是确定性的：对象键递归排序，数组保序，UTF-8。
 *  3. events.hash 已存在时必须先验证；不存在时按本规则补算。
 *  4. 归档文件写完后，逐条重算并与 archive_items.event_hash 比较。
 *  5. 不能被 JSON 无损表达的值（undefined / NaN / Infinity / BigInt / 函数 / 循环引用）必须显式报错，
 *     不允许静默变成 null 或丢键（第一轮审查 P2）。
 */
import { createHash } from 'node:crypto';

function badPath(pathText, why) {
  const err = new Error(`无法确定性序列化：${pathText || '<root>'} ${why}`);
  err.code = 'CANONICAL_JSON_INVALID';
  err.path = pathText;
  return err;
}

function canonicalize(value, pathText, seen) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw badPath(pathText, `是非有限数字（${value}）`);
    return JSON.stringify(value);
  }
  if (type === 'undefined') throw badPath(pathText, '是 undefined');
  if (type === 'bigint') throw badPath(pathText, '是 BigInt');
  if (type === 'function' || type === 'symbol') throw badPath(pathText, `是 ${type}`);
  if (seen.has(value)) throw badPath(pathText, '存在循环引用');
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((v, i) => canonicalize(v, `${pathText}[${i}]`, seen));
    seen.delete(value);
    return '[' + out.join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = keys.map((k) => {
    if (value[k] === undefined) throw badPath(`${pathText}.${k}`, '是 undefined');
    return JSON.stringify(k) + ':' + canonicalize(value[k], pathText ? `${pathText}.${k}` : k, seen);
  });
  seen.delete(value);
  return '{' + parts.join(',') + '}';
}

/** 递归按键名排序后的稳定 JSON；遇到无法无损表达的值直接抛 CANONICAL_JSON_INVALID。 */
export function canonicalJson(value) {
  if (value === undefined) throw badPath('', '是 undefined');
  return canonicalize(value, '', new WeakSet());
}

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * 原始字节的 SHA-256（第三轮审查 P1-2）。
 * 归档文件必须先读成 Buffer，直接对字节哈希；禁止 toString('utf8') 后再哈希
 * （非法 UTF-8 会被替换成 U+FFFD，不同字节可能得到同一个 digest）。
 */
export function sha256Buffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 文件 digest 的唯实现：与 sha256Buffer 同一份字节级逻辑。 */
export function fileDigest(bytes) {
  return sha256Buffer(bytes);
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
