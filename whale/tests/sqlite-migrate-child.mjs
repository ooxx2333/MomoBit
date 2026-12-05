/**
 * 迁移子进程：只给「真实强杀」测试用（V 用例）。
 * 参数：home dshHome dbPath archivesDir [resume]
 */
import fs from 'node:fs';
import { migrate } from '../tools/lib/sqlite/migrate.mjs';

const [home, dshHome, dbPath, archivesDir, mode, phaseFile] = process.argv.slice(2);
const out = migrate({
  home, dshHome, dbPath, archivesDir, resume: mode === 'resume',
  hooks: {
    afterEventsCommit: () => {
      if (!phaseFile) return;
      fs.writeFileSync(phaseFile, 'events-committed');
      // 停在这里等父进程来杀：否则子进程可能先跑完，父进程等到的是一个「正常退出」。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    },
  },
});
process.stdout.write(JSON.stringify({ ok: out.ok, stats: out.stats }));
