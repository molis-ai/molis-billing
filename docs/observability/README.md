# Molis Billing 监控看板

在 Grafana 13 的 **Dashboards → New → Import** 导入 `grafana-billing-dashboard.json`，选择接收 Cloudflare Workers 日志的 Loki 数据源。UID 为 `molis-billing-observability-v2`。在 `env` 中单选 `prod` 或 `test`。本机 `dev` 不向 Grafana 导出。

**Molis Auth 看板**链接保留所选环境及时间范围。将响应头中的完整 UUID 填入 `request_id`，在后端页查看 Auth BFF、Billing 和 Auth 鉴权入口的同环境事件。清空 ID 后串联面板不执行查询。改生成器后运行 `node docs/observability/build-billing-dashboard.mjs`，再运行 `node --test scripts/observability-dashboard.test.mjs`。

| 事件 | 字段及计数口径 |
| --- | --- |
| `billing.order.event` | `action` 为 created、paid、refunded、expired。另有 `provider`、`outcome`、`error_code` |
| `billing.credit.event` | `action` 为 grant、hold、consume、settle、release、expire、hold_timeout。另有 `outcome`、`error_code`、非负 `amount`。状态提交成功才计成功，重放不重复 |
| `billing.entitlement.checked` | `allowed`、`reason`。理由为 ok、inactive 或固定错误码 |
| `billing.webhook.event` | `provider` 为 mock 或 unknown，`outcome` 为 accepted、ignored 或 rejected，另有 `error_code` |
| `billing.upstream.request` | `upstream` 为 molis-auth，`action` 为 authorize_user 或 authorize_platform_audit，另有 `status`、`outcome`、`error_code`、`duration_ms` |

| 位置 | 面板和来源 |
| --- | --- |
| 顶部 | kpi-availability、kpi-errors 使用 `billing.http.request`。kpi-payment 使用支付事件，kpi-auth 使用授权事件，kpi-maintenance 使用维护摘要 |
| 业务 | b1、b2 使用订单动作、结果及错误码。b3、b4 使用 Credits 动作和额度。b5 使用权益校验与 Webhook 事件 |
| 后端 | k1、k2、k4 使用 HTTP 的归一化路由、状态、延迟和错误码。k3 使用 Auth 鉴权的动作、结果、错误码和延迟。k5 使用维护摘要及逐项失败。k6 按请求 ID 串联两仓日志 |

存活与就绪探针成功时不写 HTTP 事件，探针错误仍可在 k4 查询。维护的 `expire.processed` 为实际过期订单数，`sync.processed` 为处理完成的账本主体数，`purge.processed` 为删除的回执数。维护摘要与失败明细共用运行 ID。

## P0 告警

在 Grafana Alerting 为 `prod` 建规则，评估间隔 1 分钟。复制对应面板查询并将看板变量替换为固定值。

| 告警 | 建议触发条件 |
| --- | --- |
| 核心 API 不可用 | 5 分钟窗口可用率低于 99%，窗口请求至少 20 次，持续 5 分钟 |
| 5xx 激增 | 5 分钟窗口内超过 10 次，持续 5 分钟 |
| Auth 鉴权持续变慢 | 最近 10 分钟鉴权 P95 超过 2,000 ms，持续 5 分钟 |
| 支付成功率下降 | 最近 10 分钟支付成功率低于 95%，且至少 20 次尝试，持续 5 分钟 |
| 维护超时 | 近两小时任一次维护达到 8,000 ms |
| Cron 心跳缺失 | 按 5 分钟调度，`absent_over_time(<billing.maintenance 的日志查询>[15m]) > 0` |

心跳查询从 k5 的 `billing.maintenance` 流中保留事件和环境过滤，去掉 `unwrap`。外部探针可独立覆盖 Worker 或日志导出中断。
