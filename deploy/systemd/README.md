# Telegram proxy units (tg-proxy)

`tg-proxy.service` runs the host xray on `127.0.0.1:20970` (socks) / `:20971` (http);
`tg-proxy-sync.timer` (daily 05:40) and `tg-proxy-watch.timer` (every 15 min) keep it alive
by calling `tools/tg-proxy/sync.mjs`. Full rationale, exit codes and sticky semantics:
`docs/implementation/proxy-autosync.md`.

```sh
cp deploy/systemd/tg-proxy*.service deploy/systemd/tg-proxy*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tg-proxy.service tg-proxy-sync.timer tg-proxy-watch.timer
```

Manual: `node tools/tg-proxy/sync.mjs --once` / `--check`; state in `~/.local/state/tg-proxy/`.

# drama-log-rotate units

User-level unit samples; install them into `~/.config/systemd/user/`.
The rotation is weekly (Monday 00:05 local time); `rotate-logs.mjs` is
copy+truncate, so the running service keeps its append fd and loses no lines.

```sh
cp deploy/systemd/drama-log-rotate.service deploy/systemd/drama-log-rotate.timer ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now drama-log-rotate.timer
```

Check: `systemctl --user list-timers drama-log-rotate.timer --no-pager`.
Manual run: `node scripts/rotate-logs.mjs --dry-run` then `node scripts/rotate-logs.mjs`.

# drama-tracker 主服务 + 每日备份

`drama-tracker.service` 是生产主 unit 的样例（单进程 Node + `node:sqlite`，`Restart=always`）。
样例假设仓库位于 `/opt/telegram-drama-tracker`、`node` 位于 `/usr/bin/node`；如果部署路径不同，
请相应调整 `WorkingDirectory`、`ExecStart` 与 `APP_DATA_DIR`。默认监听 `127.0.0.1:8787`。
它把 `Environment=APP_BUILD_COMMIT=REPLACE_WITH_COMMIT_SHA` 显式钉进环境：`GET /api/health` 的 `build.commit`
优先读这个变量，只有它为空时才回退到 `git rev-parse HEAD`——部署目录没有 `.git`（tarball、
容器镜像）时，不设这一项的健康检查会静默报 `null`。

**生产只取一个 owner，推荐 timer。** 备份有两条触发路径：

| 路径 | 机制 | 使用条件 |
| --- | --- | --- |
| `drama-backup.timer`（**推荐**） | 每日 oneshot 起一个短命进程跑同一条代码路径，与主进程隔离、主服务可随意重启 | 有 systemd 的部署 —— `drama-tracker.service` 里保持 `APP_BACKUP_ENABLED=0` |
| 内建 worker | 主服务内到 `APP_BACKUP_HOUR:APP_BACKUP_MINUTE`（默认 04:30）跑一次 | **没有** systemd timer 的部署（容器 / 其它 init）：把 `APP_BACKUP_ENABLED=1` 给它 |

两条都开也安全：幂等性来自数据库而不是内存——只要 `backups` 表里有**当天**（本地日期）的
`completed` 行，无论哪条路径先跑，另一条都会跳过，不会产生第二份。但两个 owner 会让"今天到底谁跑"变得不可推理，
所以样例 unit 默认只留 timer 一个。`Persistent=true` 让 04:30 关机的机器开机后补跑一次。

```sh
cp deploy/systemd/drama-tracker.service ~/.config/systemd/user/
cp deploy/systemd/drama-backup.service deploy/systemd/drama-backup.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now drama-tracker.service
systemctl --user enable --now drama-backup.timer     # 唯一的备份 owner（推荐）
loginctl enable-linger "$USER"
```

每条自动备份都会：`VACUUM INTO` 快照 → 写 manifest → 用 `verifyBackup()` 复核 SHA-256 →
记录 `backup.auto.completed` 事件。失败语义是刻意的：

- **校验失败**（`backup.auto.verify_failed`）= `degraded`：本次备份保留，**旧备份一份都不删**，
  并让 oneshot 以退出码 1 结束（`systemctl --user --failed` 能看见）。
- **同盘**（`backup.auto.same_device`）：备份目录与业务库 `st_dev` 相同 → 只记 warning，不阻断。
  想真正隔离就设 `APP_BACKUP_DIR` 到另一块盘/挂载点。
- **保留策略**（`backup.auto.retention`）：按 `created_at` 删最旧，保留 `APP_BACKUP_RETENTION`（默认 7），
  最近一份永不删除；只删备份目录内、且确实存在的目录。**历史备份记录（`backups` 表行）随保留策略一起清理**，
  不是 bug：`GET /api/backups` 只展示仍在保留窗口内的备份。

核对：`systemctl --user list-timers drama-backup.timer --no-pager`、
`journalctl --user -u drama-backup.service`、
`ls -1t <APP_DATA_DIR>/backups`、`curl -s http://127.0.0.1:8787/api/backups`。

手动跑一次：`systemctl --user start drama-backup.service`（跳过"到点"判断，但仍受"当天已备份"约束）；
不起 systemd 时等价命令是 `APP_BACKUP_ENABLED=1 node server/src/workers/backup.ts`，输出一行 JSON 结果，
退出码 `1` 表示本次备份 `failed`/`degraded`。真正"立刻再来一份"用 `POST /api/backup`。

## Dev finalizer transient unit (Slice 3A)

`server/src/services/dev/deploy.ts` starts `scripts/dev-finalizer.mjs` with a
user-level transient unit:

```sh
systemd-run --user --collect --no-block \
  --unit=dev-finalize-<jobId> \
  --working-directory=<repo> \
  --setenv=XDG_RUNTIME_DIR=... --setenv=DBUS_SESSION_BUS_ADDRESS=... \
  --setenv=HOME=... --setenv=PATH=... \
  <absolute node> <repo>/scripts/dev-finalizer.mjs \
  --job-id <id> --db <repo>/data/app.db --repo <repo> \
  --service drama-tracker --port 8787 \
  --prev-sha <prev> --merge-sha <merge> \
  --expected-schema <latest migration file> \
  --log <repo>/logs/dev-finalizer-<id>.log
```

Notes:

- The finalizer runs outside the tracker process and writes
  `artifacts/dev-jobs/<id>/finalizer.{json,log}`; a terminal marker makes a
  second launch skip.
- It needs permission to control the user unit (`systemctl --user`) and to push
  `origin main`; `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS` must point at the
  user manager bus (the caller supplies them, systemd-run does not inherit them).
- Do not run two finalizers for the same job; the marker/state guard is
  intentional.
- This unit is a normal transient unit, not enabled at boot. `--collect` removes
  it after exit; inspect with `journalctl --user -u dev-finalize-<id>` and
  `systemctl --user status dev-finalize-<id>`.
