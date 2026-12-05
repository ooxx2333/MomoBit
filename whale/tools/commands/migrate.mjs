/**
 * `migrate` 命令：JSON → SQLite 迁移工具（阶段 2.1）
 *
 * 用法：
 *   migrate preflight [--home <dir>] [--dsh <dir>] [--json]
 *   migrate backup    [--backup <dir>]
 *   migrate run       --db <file.sqlite> [--archives <dir>] [--backup <dir>] [--report <dir>] [--resume]
 *   migrate verify    --db <file.sqlite> [--archives <dir>]
 *
 * 只读源数据；不创建生产库、不改 JSON、不接线运行时。
 */
import path from 'node:path';
import os from 'node:os';
import { preflight, backup, migrate, verify, runMigration } from '../lib/sqlite/migrate.mjs';
import { HOME, DSH_HOME } from '../lib/paths.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'preflight';
const flag = (name, fallback = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes('--' + name);

const home = path.resolve(flag('home', HOME));
const dshHome = path.resolve(flag('dsh', DSH_HOME));
const dbPath = flag('db') ? path.resolve(flag('db')) : '';
const archivesDir = flag('archives') ? path.resolve(flag('archives')) : dbPath ? path.join(path.dirname(dbPath), 'archives') : '';
const backupDir = flag('backup') ? path.resolve(flag('backup')) : path.join(dshHome, 'migration-backup');
const reportDir = flag('report') ? path.resolve(flag('report')) : path.join(dshHome, 'migration-reports');

function print(value, asJson) {
  if (asJson) console.log(JSON.stringify(value, null, 2));
  else if (typeof value === 'string') console.log(value);
  else console.log(JSON.stringify(value, null, 2));
}

try {
  if (cmd === 'preflight') {
    const pre = preflight({ home, dshHome });
    if (has('json')) print(pre, true);
    else {
      console.log(`预检：${pre.ok ? '可以迁移' : '被阻断'}`);
      console.log(`命名空间 fp：${pre.fp || '(无)'}`);
      console.log('数量：' + JSON.stringify(pre.counts, null, 2));
      for (const b of pre.blocked) console.log(`✗ ${b.code}：${b.message}`);
      for (const w of pre.warnings) console.log(`⚠ ${w.code}：${w.message}`);
    }
    process.exitCode = pre.ok ? 0 : 2;
  } else if (cmd === 'backup') {
    const bak = backup({ home, dshHome, backupDir });
    print(has('json') ? bak.manifest : `备份完成：${bak.dir}（${bak.manifest.count} 个文件）`, has('json'));
  } else if (cmd === 'run') {
    if (!dbPath) throw new Error('缺少 --db <file.sqlite>');
    const out = runMigration({ home, dshHome, dbPath, archivesDir, backupDir, reportDir, resume: has('resume') });
    print(has('json') ? out : `迁移${out.ok ? '通过' : '未通过'}：${out.mdFile || out.jsonFile || '(无报告)'}`, !has('json'));
    process.exitCode = out.ok ? 0 : 2;
  } else if (cmd === 'verify') {
    if (!dbPath) throw new Error('缺少 --db <file.sqlite>');
    const ver = verify({ home, dshHome, dbPath, archivesDir });
    print(has('json') ? ver : `校验${ver.ok ? '通过' : '失败'}：事件 ${ver.actual.events} / 归档事件 ${ver.actual.archiveEvents}`, !has('json'));
    for (const p of ver.problems) if (!has('json')) console.log(`✗ ${p.code} ${JSON.stringify(p)}`);
    process.exitCode = ver.ok ? 0 : 2;
  } else if (cmd === 'help' || cmd === '--help') {
    console.log('migrate preflight|backup|run|verify（--home/--dsh/--db/--archives/--backup/--report/--resume/--json）');
  } else {
    throw new Error(`未知子命令：${cmd}`);
  }
} catch (e) {
  console.error(`迁移失败：${e.code || 'ERROR'} ${e.message}`);
  if (e.detail) console.error(JSON.stringify(e.detail, null, 2));
  process.exitCode = 1;
}
