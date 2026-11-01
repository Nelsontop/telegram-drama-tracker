# drama-log-rotate units

Copies of the user-level units installed in `~/.config/systemd/user/`.
The rotation is weekly (Monday 00:05 local time); `rotate-logs.mjs` is
copy+truncate, so the running service keeps its append fd and loses no lines.

```sh
cp deploy/systemd/drama-log-rotate.service deploy/systemd/drama-log-rotate.timer ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now drama-log-rotate.timer
```

Check: `systemctl --user list-timers drama-log-rotate.timer --no-pager`.
Manual run: `node scripts/rotate-logs.mjs --dry-run` then `node scripts/rotate-logs.mjs`.
