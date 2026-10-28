---
status: superseded by ADR-0005
---

# 告警由应用内直连 MagicPush

无人值守要求故障能通知到人，但仓库里没有任何外部告警通道。复用的 `wechat-push` 只是一台 Windows 上的 CLI（绝对路径、token 写死在脚本里），Docker/NAS 容器内不存在；新建 NAS 中继服务又超出本项目边界。因此应用内直接实现同一协议（POST 到 MagicPush），地址与 token 作为设置项并用 AES-256-GCM 加密存储。

## Consequences

token 会随业务库一起进入备份，必须掩码与脱敏；容器必须能访问 MagicPush 所在主机。微信会话不到 24 小时会过期且重试无用，所以告警必须支持失败落盘、下次补发。
