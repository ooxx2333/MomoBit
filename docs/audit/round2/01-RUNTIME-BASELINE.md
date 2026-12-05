# 第二轮审查 · 01 运行基线

## 结论（先回答你最关心的那个问题）

**`restructure/momobit-v1` 就是目前在跑的桃桃。**

- DSH 实际加载的插件目录：`C:\Users\123\Documents\deepseek-harness\default-workspace\plugins-src\dsh-bili-whale`
- 仓库对应目录：`whale/`（`restructure/momobit-v1` 分支，提交 `1c94bb2`）
- 逐文件比对（排除 `.git`、`node_modules`）：**仅在一边的文件 0 个，内容不同的文件 0 个**，双方 `package.json` 版本都是 `1.0.4`。

因此：

| 分支 | 提交 | 与本机运行版本的关系 |
|---|---|---|
| `main` | `d8ed781` | 缺两个重构提交，**不是**线上代码 |
| `restructure/momobit-v1` | `1c94bb2` | **= 线上代码** |
| `audit/initial-architecture` | `2da94e1` | 基于 `1c94bb2`，只加了 `docs/audit/` 五份报告 |
| `audit/round2-runtime` | 本文件所在分支 | 基于 `2da94e1`，只加 `docs/audit/round2/` |

## 影响

1. 后续所有改造都以 `1c94bb2`（或 `2da94e1`）为基线，**不要从 `main` 开始**，否则会把重构回退掉。
2. 你提的「阶段 0：确认重构分支与主分支关系」到此有答案：`restructure/momobit-v1` 领先 `main` 两个提交、且它就是运行版；`main` 落后，应尽快把 `main` 快进/合并到 `1c94bb2`，否则以后从 `main` 拉分支会丢代码。
3. 运行目录是 **link 安装**（`plugin_manager install_bundle(target="link:...")`），也就是说：**改 `plugins-src/dsh-bili-whale` 就等于改线上**。改造阶段必须把新代码先放进独立副本目录（用 `DSH_HOME` 指向临时家目录跑 `deps`/`selftest`/`round --dry`），验收通过后再替换运行目录并重载插件。

## 复核方法（可重复）

```powershell
$repo='...\momobit-repo\whale'; $run='...\plugins-src\dsh-bili-whale'
# 两边各自递归列出文件（排除 .git/node_modules），比对相对路径集合与每个文件的 MD5
```

结果：`仅仓库有 0 / 仅运行有 0 / 内容不同 0`。

## 风险

- 运行目录没有 git 保护，任何误改都无法 `git checkout` 回滚；建议把 `plugins-src/dsh-bili-whale` 也初始化成 git 仓库（指向同一 remote 的 `restructure/momobit-v1`），后续在这里直接 `git pull` 升级。
- 仓库里的 `whale/` 是**拷贝**，与运行目录之间没有任何自动同步机制，两边会慢慢漂移；这也是本次能确认「一致」只是因为拷贝发生在同一天。
