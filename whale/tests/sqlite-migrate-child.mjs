/**
 * 迁移子进程：只给「真实强杀」测试用（V 用例）。
 * 参数：home dshHome dbPath archivesDir [resume]
 */
import { migrate } from '../tools/lib/sqlite/migrate.mjs';

const [home, dshHome, dbPath, archivesDir, mode] = process.argv.slice(2);
const out = migrate({ home, dshHome, dbPath, archivesDir, resume: mode === 'resume' });
process.stdout.write(JSON.stringify({ ok: out.ok, stats: out.stats }));
