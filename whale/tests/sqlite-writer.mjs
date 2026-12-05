/** 并发写测试的 worker：同一个 dedupeKey 写事件，打印 id|duplicated。 */
import { openStore } from '../tools/lib/sqlite/store.mjs';

const [, , file, fp, dedupeKey] = process.argv;
const store = openStore({ file, fp });
const r = store.record('observed', { text: 'concurrent', dedupeKey }, { dedupeKey, text: 'concurrent' });
store.close();
process.stdout.write(`${r.id}|${r.duplicated}`);
