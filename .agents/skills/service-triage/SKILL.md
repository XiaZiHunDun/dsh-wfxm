---
name: service-triage
description: 服务排障：svc_status 看状态 → svc_logs 看日志 → 端口/资源 → 只报告不擅修
whenToUse: 服务异常、接口不通、或 owner 说"某个服务挂了/有问题"时
---

# service-triage

排障的目标是**先定位、再报告**。默认只读，不重启、不改配置、不改代码；
需要写操作时回到审批流程，由 owner 确认。

## 1. 看状态

1. `svc_list` 找到目标服务的确切名字。
2. `svc_status` 看运行状态、最近失败、资源占用。

## 2. 看日志

1. `svc_logs` 取最近时间窗日志，优先看 ERROR / 失败退出 / 超时。
2. 用 `grep`/`read` 在日志落盘位置做关键字检索；记录 `correlation_id` 便于串联。

## 3. 查端口与资源

1. `bash` 只读命令：`ss -ltnp`、`df -h`、`free -m`、`uptime`。
2. 不做 `kill`、`restart`、`systemctl stop` 等写操作。

## 4. 报告

- 现象：什么时间、什么服务、什么表现。
- 证据：关键日志行 + 端口/资源数据。
- 判断：最可能的原因（按可能性排序），以及还需要什么信息。
- 建议：只给动作建议，不擅自执行；高风险动作明确标注需要审批。
