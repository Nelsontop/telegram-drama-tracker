# drama-log-rotate units

Copies of the user-level units installed in `~/.config/systemd/user/`.
The rotation is weekly (Monday 00:05 local time); `rotate-logs.mjs` is
copy+truncate, so the running service keeps its append fd and loses no lines.

```sh
cp deploy/systemd/drama-log-rotate.service deploy/systemd/drama-log-rotate.timer ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now drama-log-rotate.timer
```

Check: `systemctl --user list-timers drama-log-rotate.timer --no-pager`.
Manual run: `node scripts/rotate-logs.mjs --dry-run` then `node scripts/rotate-logs.mjs`.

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
  --service drama-tracker --port 3000 \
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
