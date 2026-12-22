# Telegram 代理自愈链路（tg-proxy autosync）

`drama-tracker` 的 Telegram 会话只依赖一个本地 SOCKS 入口：`socks5://127.0.0.1:20970`。
本模块负责让这个入口在「机场订阅每天换域名」的前提下持续可用：拉订阅 → 过滤出 xray
能跑的节点 → 逐个真机实测 → 写配置 → 重启 xray → 自检；坏了 15 分钟内自愈。

> 说明：示例中的主机名、IP 与域名已脱敏，仅作格式示例。

相关文件：

| 路径 | 作用 |
| --- | --- |
| `tools/tg-proxy/sync.mjs` | 同步脚本（Node ESM，零第三方依赖） |
| `deploy/systemd/tg-proxy*.{service,timer}` | 单元文件（仓库副本） |
| `~/.config/tg-proxy/config.json` | 运行配置（600，含订阅令牌；`subscriptionSocksPort` 控制订阅拉取的本地 SOCKS 端口） |
| `~/.local/state/tg-proxy/xray.json` | 生成的 xray 配置（600，含节点凭据） |
| `~/.local/state/tg-proxy/state.json` | 状态（无 uuid / 无链接 / 无订阅地址） |
| `~/.local/state/tg-proxy/sync.log` | 运行日志（2 MB 轮转，链接脱敏） |
| `~/.local/bin/xray` | 从 `v2raya` 容器拷出的 xray 26.1.23 |

## 1. 为什么自建，而不是靠 v2rayA

- v2rayA 容器里自带的 xray **不支持 hysteria2 / anytls**。订阅正文今天 70 条 = 19×vless +
  29×hysteria2 + 22×anytls，v2rayA 日志直接 `unsupported link type: hysteria2`，几条线路它连
  解析都做不到。
- v2rayA 是「人在 Web UI 里点选节点」的模型：订阅每天轮换后需要人工重新拉取、重新选节点。
  NAS 上的 Telegram 会话是无人值守的，人工介入不可接受。
- v2rayA 自身状态（订阅、节点选择、容器）不在本模块的改动范围：**本模块只读容器一次**
  （`docker cp` 取 xray 二进制、取当次临时配置里的可用节点作为初始 sticky 基线），之后完全
  独立，容器怎么折腾都不影响 20970。

因此链路是：**订阅 → 自筛（只留 vless/trojan）→ 自测（起临时 xray 真连 Telegram）→ 自写配置
→ 自重启 xray**，全程无 UI、无人工。

## 2. 端口约定

| 端口 | 用途 |
| --- | --- |
| `127.0.0.1:20970` | SOCKS5，给 `drama-tracker` 用（`TELEGRAM_PROXY_SERVER` 已指向它） |
| `127.0.0.1:20971` | HTTP 代理，排障 / 临时给 curl 用 |
| `127.0.0.1:21000+i` | 候选探测用临时 SOCKS（第 i 个候选，实测后立即销毁） |
| `127.0.0.1:21500+i` | 候选探测用临时 HTTP |

两个正式端口只绑 `127.0.0.1`，不对外暴露。

## 3. 行为

```
node tools/tg-proxy/sync.mjs --once      # 每日同步：强制换节点（失败仍保留旧配置）
node tools/tg-proxy/sync.mjs --check     # 健康门：20970 通 → 直接退出，不通 → 跑一次完整同步
node tools/tg-proxy/sync.mjs             # 等价于 --once
```

一次完整同步：

1. `GET` 订阅：优先经本机 SOCKS 代理拉取（候选端口自动探测：`subscriptionSocksPorts` → `subscriptionSocksPort`（默认 `20170`）→ 本模块的 `socksPort`（默认 `20970`），第一个成功即采用），UA `v2rayN/6.42`，20 s 超时；全部 SOCKS 失败才回退直连（直连常被机场限流/403）。正文不是 `xxx://` 开头就按 base64 解码
   （自动补 padding、兼容 `-` `_`）。
2. 解析 `vless`（`type=tcp|ws|grpc`、`security=reality|tls`、`flow`、`sni`、`pbk`、`sid`、`fp`、
   `path`、`host`、`serviceName`）与 `trojan`（`security=tls`、`sni`、`path`）；hysteria2 /
   anytls / ss 计入跳过统计。
3. 同 `host:port` 去重（一个域名只测一次）。
4. 逐候选：写临时配置（socks `21000+i`）→ `xray -test -c` 校验 → 后台起 xray →
   通过 SOCKS5 直连 `probeUrl`（默认 `https://api.telegram.org`，8 s 超时，任何 <500 的
   HTTP 状态都算隧道通）→ 杀进程、删临时配置。每个候选的成败与耗时写进 state。
5. 取**最快成功**的节点，生成正式 `xray.json`（socks 20970 / http 20971 / 单个 proxy outbound +
   `freedom direct` / routing 把两个 inbound 都指到 proxy）。
6. `xray -test` 复核新配置 → `systemctl --user restart tg-proxy.service` → 等 2 s →
   用 20970 再实测一次；**自检通过才算成功**，否则回滚到上一份 `xray.json` 再重启。
7. 恢复联动：本轮开始时 20970 是坏的、结束时是好的，且 `drama-tracker` 处于 active，
   则重启 `drama-tracker` 让应用重建 Telegram 会话，并记一条 `recovery:` 日志。

### sticky 语义（当天订阅全挂）

**0 个可用节点时不覆盖 `xray.json`**，继续用旧节点跑：

- `xray.json` 内容与 mtime 均不变（已演练：sha256 前后一致）；
- 但仍会确保 `tg-proxy.service` 处于 active —— `--check` 场景下即使节点全挂，只要旧配置还能
  出网，20970 就会恢复（这就是「不能把自己搞断」）；
- 脚本以 `1` 退出，`mode: "sticky"` + `lastError` 写进 state，日志有 `sticky:` / `all N candidates
  failed` 行；
- 因为返回非零，`tg-proxy-sync.service` 会停在 `failed` 状态 —— 这是有意的可见告警：订阅全挂
  时不静默。

没有任何可保留配置（首次部署且当天全挂）时，脚本只报错退出，不会写出一份坏配置。

### 退出码

| 模式 | 0 | 1 |
| --- | --- | --- |
| `--once` / 默认 | 选到新节点并通过自检 | 无可用节点（sticky）或写配置失败 |
| `--check` | 结束时 20970 可用（含 sticky 恢复） | 结束时 20970 仍不可用 |

`--check` 的退出码跟「端点健不健康」走，否则 15 分钟一次的 watch 会天天把单元刷成 failed；
「有没有换到新节点」由 state 的 `mode` 与 `--once` 的退出码表达。

## 4. systemd 单元

| 单元 | 说明 |
| --- | --- |
| `tg-proxy.service` | `xray run -c ~/.local/state/tg-proxy/xray.json`，`Restart=always`、`RestartSec=5` |
| `tg-proxy-sync.service` + `.timer` | oneshot 跑 `--once`；`OnCalendar=*-*-* 05:40:00`、`Persistent=true` |
| `tg-proxy-watch.service` + `.timer` | oneshot 跑 `--check`；`OnBootSec=3min`、`OnUnitActiveSec=15min` |

安装（已在本机执行）：

```sh
cp deploy/systemd/tg-proxy*.service deploy/systemd/tg-proxy*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tg-proxy.service
systemctl --user enable --now tg-proxy-sync.timer tg-proxy-watch.timer
```

`tg-proxy.service` 用 `%h` 展开家目录；`sync/watch` 单元以 `/opt/telegram-drama-tracker` 为仓库目录，
并显式带 `XDG_RUNTIME_DIR=%t`、`DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus`，
因为 oneshot 里要回头调用 `systemctl --user restart`。`loginctl enable-linger $USER` 已开启
（`Linger=yes`），所以用户单元在无人登录时照常运行。

## 5. 配置与状态

`~/.config/tg-proxy/config.json`（600）：

```json
{ "subscriptionUrl": "<token>", "socksPort": 20970, "httpPort": 20971,
  "probeUrl": "https://api.telegram.org", "probeTimeoutMs": 8000,
  "xrayBin": "/usr/local/bin/xray" }
```

示例值按实际安装位置填写；工具默认使用 `$HOME/.local/bin/xray`。

`~/.local/state/tg-proxy/state.json`：`{ mode, node:{host,port,protocol}, configPath,
updatedAt, lastError, tried:[{host,port,protocol,ok,ms,status|error}] }`。
**不写 uuid、不写密码、不写完整链接、不写订阅地址**（`grep -E '[0-9a-f]{8}-[0-9a-f]{4}-'`
命中 0 次）。

## 6. 脱敏与轮转

- 日志里所有链接一律塌成 `vless ***@host:port`（连 `://` 分隔符都去掉，保证
  `grep 'vless://' sync.log` 恒为 0），`pbk` / `sid` / `uuid` 之类的查询参数一律 `***`。
- 进程内维护 secrets 集合（uuid、pbk、sid、订阅地址及其重定向），日志落盘前逐个替换。
- `sync.log` 超过 2 MB 时只保留尾部 256 KB（按行切断），不会无限增长。

## 7. 已知限制

- **hysteria2 / anytls 目前不被 xray 支持**（容器内 `unsupported link type: hysteria2`）。
  订阅里这两类只会计入跳过统计；如果某天机场只给这两类，链路会进入 sticky。
- 订阅每天轮换，**节点可用性无法保证**。本模块只能保证「有可用节点就用最快的，没有就用旧的」。
- 自建链路依赖订阅可达（订阅域名本身也可能被换/被封）；订阅拉取失败同样走 sticky。
- 依赖：`~/.local/bin/xray` 二进制（从容器拷出，26.1.23）、`systemctl --user` 可用、
  `linger` 已开启。xray 与容器已解耦，但**不要**升级容器时顺带删掉家目录里的这份二进制。
- `--check` 每 15 分钟跑；节点全挂的那天每次都会做实测（约 20-30 s 的 CPU/网络开销）。

## 8. 2026-12-05 实测：全挂的根因是账号配额，不是协议或网络

当天订阅 70 个节点（29 hysteria2 / 22 anytls / 19 vless）**无一可用**。用临时
`sing-box 1.14.7`（支持全部三种协议）逐个真机验证，并用旧凭据节点
`edge-a.example.com:443`（vless+REALITY）作控制组：

| 协议 | 节点 | 成功 | 服务端表现 |
| --- | --- | --- | --- |
| hysteria2 | 29 | 0 | QUIC/TLS1.3 握手成功，随后 **404 认证失败**（Hysteria 服务端拒绝凭据） |
| anytls | 21（去重） | 0 | TLS 建连成功后**静默断开**，无协议层报错 |
| vless（对照） | 19 | 0 | 同样被服务端秒关 |
| 控制组 edge-a | 1 | **1（302 / 1.49s）** | 同样的 sing-box、同样的 socks 入站，全链路正常 |

订阅自带的状态节点写明：`剩余流量：0`、`距离下次重置剩余：8 天`、`套餐到期 2027-01-13`。

结论：
- **不是 UDP/QUIC 被墙，也不是 anytls 不被本机支持**——握手都到了服务端，是**账号配额耗尽 / 凭据被拒**。
- 现在 20970 之所以还能用，是 sticky 保住的**旧凭据节点**（与当天订阅里的 UUID 不是同一套）。
- 换内核（xray → sing-box）解决不了配额问题，但**配额恢复后**能让 51 个 hysteria2/anytls
  节点一起参与选优；切换时的关键点：订阅按 `UA=sing-box/1.14.7` 直接返回 JSON、
  删掉 `dns`/`tun`/`route` 段只留 socks 入站、hy2 与 vless 分组独立探活（hy2 超时 6s 会拖垮判定）。

## 9. 供容器使用的监听地址（2026-12-05 追加）

默认只监听 `127.0.0.1`。容器里的服务要过这个代理时必须走 docker 网桥网关
（示例：`<docker-network>` → `172.17.0.1`），所以配置里加了：

```json
{ "listenHosts": ["127.0.0.1", "172.17.0.1", "172.18.0.1", "…", "172.31.0.1"] }
```

生成器按 `listenHosts × {socks,http}` 展开 inbounds，每个地址一组 `socks-in@<host>`
与 `http-in@<host>`；`127.0.0.1` 永远会被补上。示例部署把 `127.0.0.1` 与 docker0 及若干 `br-*` 网关
（如 `172.17.0.1`–`172.31.0.1`）一起挂上。实测：`172.17.0.1` / `172.31.0.1` 的 `:20971` 走 `generate_204`
均 `204`（1.15–2.43s）；`<api-container>` 容器内经 `http://172.17.0.1:20971` 取 `204 / 1.16s`。

注意：这只对 docker 网桥开放（如 `172.17.0.0/16`），局域网其它设备仍连不上；
要对外提供再加对应网卡地址，**不要**直接写 `0.0.0.0`（xray 的 socks/http 入站是
无认证的）。

## 10. 局域网设备使用（带认证）

手机/电脑要过这个代理时，走 NAS 的局域网地址，**必须带认证**——xray 的 socks/http
入站没有账号就是开放代理，等于给整个局域网开了个出口。

配置（`~/.config/tg-proxy/config.json`，600）：

```json
"lanListen": {
  "hosts": ["192.168.1.10", "192.168.1.11", "10.0.0.10"],
  "username": "drama",
  "password": "<随机>"
}
```

生成器为每个 LAN 地址额外产出：
- `http-lan@<host>:20971` —— `protocol: http` + `settings.accounts`（HTTP Basic）
- `socks-lan@<host>:20970` —— `protocol: socks` + `auth: password` + `accounts`

`hosts` 与账号缺一不可：只填 hosts 不填账号会被忽略并告警（拒绝暴露无认证代理）。
回环（`127.0.0.1`）与 docker 网桥仍是无认证的，只服务本机与容器。

实测：无认证 `192.168.1.10:20971` 被拒；带认证 http `204 / 2.13s`、socks `302 / 1.78s`；
`192.168.1.11`（WiFi 网卡）同样 `204`；`127.0.0.1:20970`（应用）不受影响 `302`。

> 换密码：改 config 的 `password` 后跑一次 `node tools/tg-proxy/sync.mjs --once`，
> 或直接重建 `xray.json` 并 `systemctl --user restart tg-proxy`。

## 11. 共存：v2rayA 透明代理不会劫走本链路

v2rayA 启动时会装 `ip rule add fwmark 0x40/0xc0 table 100`（从它的二进制里读出来的），
把未标记的出站流量重定向进自己的 tproxy。本链路与它共存的做法：

- 生成的 proxy outbound 带 `streamSettings.sockopt.mark = 64`（即 `0x40`），
  配置项 `outboundMark`，默认 64；v2rayA 的规则会放行已标记的流量，因此我们的
  `xray → 节点` 不会被二次劫持成环。
- `--check` 失败时会读 `ip rule show`，若命中 `fwmark 0x40/0xc0` 或 `lookup 100`，
  日志会额外提示「本机存在透明代理规则，检查是否成环」，避免又把锅算在机场头上。
- 端口不冲突：tg-proxy 用 `20970/20971`，v2rayA 用 `20170/20171`。

实测：打标后 `xray -test` 通过、服务重启后 `127.0.0.1:20970 → 302 / 3.36s`；
当前 `ip rule` 里没有 v2rayA 的规则（它没在跑），标记对无规则环境无副作用。

## 12. 备用出口：v2rayA（保留，不自动切换）

主出口是 `tg-proxy`（`20970` socks / `20971` http，节点由每日同步自动挑）。
v2rayA 保留为**人工备用出口**，不参与自动切换：

| 出口 | 端口 | 进程 | 节点来源 |
| --- | --- | --- | --- |
| 主 | `20970` / `20971` | `tg-proxy.service`（`~/.local/bin/xray`） | 订阅每日同步 + sticky |
| 备 | `20170` / `20171` / `20172` | 容器 `v2raya`（面板 `http://<NAS>:2017`） | 面板里手工选 |

2026-12-05 实测两条都通（各 `204`，约 2.5s），且当天两者连的是同一节点
`edge-a.example.com:443`——因为订阅里的 vless 全挂，v2rayA 也停在旧节点上。

**把应用切到备用出口**（三行，可回滚）：

```sh
sed -i 's|^Environment=TELEGRAM_PROXY_SERVER=.*|Environment=TELEGRAM_PROXY_SERVER=socks5://127.0.0.1:20170|' \
  ~/.config/systemd/user/drama-tracker.service
systemctl --user daemon-reload && systemctl --user restart drama-tracker
```

切回主出口把 `20170` 换成 `20970` 即可。

注意事项：
- 两套各开连接，若共用同一套机场凭据，机场侧会算两份并发/流量；
- v2rayA 的节点要在它自己的面板里选，`tg-proxy` 的节点由 `--once` 自动挑，两边互不影响；
- v2rayA 若打开透明代理会插 `ip rule fwmark 0x40/0xc0 table 100`，主出口已带同样标记（见第 11 节），不会被打环。

## 13. 节点选择以 v2rayA 面板为准

`tg-proxy` 不再自己拍板选节点。默认 `preferV2raya: true`，每次同步先读 v2rayA
为它自己的 core 生成的配置（`docker exec v2raya cat /etc/v2raya/config.json`），
从中取出「`20170/20171/20172` 入站实际路由到的那个 outbound」，**原样复用**该出站
（连 UUID / REALITY 参数一起），只补上 `sockopt.mark`。面板里换节点，我们就跟着换。

回退顺序（每一层都会写日志说明原因）：

1. **v2rayA 面板当前节点** —— 读得到、`xray -test` 通过、隧道实测 302 → 采用，`source: v2raya`；
2. **订阅扫描** —— 读不到 v2rayA（容器停了/配置异常）或该节点不通时，退回"拉订阅 + 逐节点实测选最快"，`source: subscription`；
3. **sticky** —— 上面都不行就用上一份可用配置。

`--check` 每 15 分钟除了探活，还会比对「面板当前节点 vs 我们正在用的节点」，
不一致就立刻跟随（`reason=follow-panel`），无需等每日同步。

配置项：

```json
"preferV2raya": true,
"v2raya": { "container": "v2raya", "configPath": "/etc/v2raya/config.json" }
```

实测（2026-12-05 23:52）：面板在 `edge-b.example.com:443` → `--once` 采到
`mode=v2raya / source=v2raya`，重启后 `20970 → 302 / 2.17s`；把 state 伪造成旧节点再
跑 `--check`，日志出现 `panel is on edge-b… (we are on stale.example), following the
panel`，随后自动切回并 302。
