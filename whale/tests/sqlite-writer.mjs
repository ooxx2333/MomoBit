/**
 * 并发写测试 worker。
 * 用法：node sqlite-writer.mjs <db> <fp> <key> <dedupe|distinct>
 *   dedupe   → 同一个 dedupeKey（应只产生一条事件）
 *   distinct → 不带 dedupeKey（各自一条）
 * 输出：<eventId>|<duplicated>
 */
import { openStore } from '../tools/lib/sqlite/store.mjs';

const [, , file, fp, key, mode] = process.argv;
const store = openStore({ file, fp });
const opts = mode === 'distinct'
  ? { text: `distinct ${key}` }
  : { dedupeKey: key, text: `dedupe ${key}` };
const r = store.record('observed', { text: `并发 ${key}` }, opts);
store.close();
process.stdout.write(`${r.id}|${r.duplicated}`);
