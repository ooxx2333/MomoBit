# S2 SQLite Kernel 交付说明

基线：`5af2335`（设计 v4）。范围：`sqlite-kernel.mjs` + 契约测试，未接线、未建生产库。

- `whale/tools/lib/storage/sqlite-kernel.mjs`：11 原语；ConnectionGate（可取消队列、单调时钟、4096ms 总 deadline）；AsyncLocalStorage 重入；checkpoint 权威 + runtime_state 投影；归档文件+行双写与 digest 校验。
- `whale/tests/kernel-sqlite.test.mjs`：S2-1…S2-15 全过（含 6 进程并发、SIGKILL、连接隔离、租约隔离、重入误判、排队超时不补执行）。
- `whale/tests/sqlite-kernel-child.mjs`：并发/崩溃子进程夹具。
- 已知差异：SQLite 用 deadline 硬预算（JSON 保持 S1 的 80×50ms）；`read()` 不重试。
- 未做：与 StoragePort 接线、迁移工具改造、性能基准。

## 第二轮修复（提交 def8ed6）

1. **S2-4 真崩溃**：子进程 mutator 改为同步函数，`afterMutate` 内 `process.kill(process.pid,'SIGKILL')`；父进程断言 `spawnSync(...).signal === 'SIGKILL'`，再重启库验证 `count` 为初始值。
2. **schema 复用**：`sqlite-kernel.mjs` 不再自建表，直接执行 `docs/phase2/schema.sql`（34 表，含状态机与部分唯一索引）；`meta(fp,key,value)`、`runtime_state(fp,key,value,digest,updated_at)`、`archives(...,created_at,updated_at,completed_at)` 按正式结构写入。
3. **COMMIT 语义**：`tx`/`lock.release`/`checkpoint` 统一走 `commitOrUnknown()` —— 失败回滚后抛 `TXN_UNKNOWN`，不重放、不吞异常；租约释放失败同样上报不确定。
4. **BEGIN 退避**：`SQLITE_BUSY` 时 `Atomics.wait` 有界睡眠（≤50ms，且不超过 deadline），不再忙循环。

测试：`kernel-sqlite` 15/15；`kernel-atomic-parity`、`kernel-s1-acceptance`、`kernel-s1-legacy-parity`、`storage-contract` 三轮全绿；`node --check` 0。
