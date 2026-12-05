# S2 SQLite Kernel 交付说明

基线：`5af2335`（设计 v4）。范围：`sqlite-kernel.mjs` + 契约测试，未接线、未建生产库。

- `whale/tools/lib/storage/sqlite-kernel.mjs`：11 原语；ConnectionGate（可取消队列、单调时钟、4096ms 总 deadline）；AsyncLocalStorage 重入；checkpoint 权威 + runtime_state 投影；归档文件+行双写与 digest 校验。
- `whale/tests/kernel-sqlite.test.mjs`：S2-1…S2-15 全过（含 6 进程并发、SIGKILL、连接隔离、租约隔离、重入误判、排队超时不补执行）。
- `whale/tests/sqlite-kernel-child.mjs`：并发/崩溃子进程夹具。
- 已知差异：SQLite 用 deadline 硬预算（JSON 保持 S1 的 80×50ms）；`read()` 不重试。
- 未做：与 StoragePort 接线、迁移工具改造、性能基准。
