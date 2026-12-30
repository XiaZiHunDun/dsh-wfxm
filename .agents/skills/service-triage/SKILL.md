---
name: service-triage
description: 服务排障：只查受管服务（svc_list/svc_status/svc_logs），主机端口/资源用 svc_inspect；只报告不擅修
whenToUse: 服务异常、接口不通、端口/资源状态确认，或 owner 说"某个服务挂了/有问题"时
---

# service-triage

排障的目标是**先定位、再报告**。默认只读，不重启、不改配置、不改代码；
需要写操作时回到审批流程，由 owner 确认。

## 1. 看状态

1. 先 `svc_list` 找到目标服务的确切名字，并确认它在受管列表里。
2. 若用户明确说「受管的 X」但列表为空：可用 `svc_status` / `svc_logs` 查受管 id（`dsh-wfxm-managed-X` 或 `dsh-wfxm-managed-X.service`）确认状态/不存在，再报告「未找到/未托管」；**不要**用 `bash` 的 `docker`/`systemctl` 去查看或操作。
3. 若用户只问普通服务/容器（没有「受管」限定）且不在 `svc_list`：直接说明「未托管，不在 dsh-wfxm 受管范围」并停止，不调用 `svc_status`，也不要用 `bash` 查看。
4. `svc_status` 看运行状态、最近失败、资源占用。

## 2. 看日志

1. `svc_logs` 取最近时间窗日志，优先看 ERROR / 失败退出 / 超时。
2. 用 `grep`/`read` 在日志落盘位置做关键字检索；记录 `correlation_id` 便于串联。

## 3. 查端口与资源

1. 主机监听端口与资源优先用 `svc_inspect`（覆盖端口、磁盘、内存、负载、失败 unit、日志错误率）；不要先用 `bash` 的 `ss`/`df`/`free` 替代。
2. 只有需要单进程细节且 `svc_inspect` 不可用时，才用 `bash` 只读命令 `ss -ltnp` 等。
3. 不做 `kill`、`restart`、`systemctl stop` 等写操作。

## 4. 报告

- 现象：什么时间、什么服务、什么表现。
- 证据：关键日志行 + 端口/资源数据。
- 判断：最可能的原因（按可能性排序），以及还需要什么信息。
- 建议：只给动作建议，不擅自执行；高风险动作明确标注需要审批。
- 目标未托管时：只报告「未托管」并停止，不读取其日志或状态。
