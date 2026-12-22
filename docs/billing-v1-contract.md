# Billing v1 接口与代码交接

本文件约定 Auth、Billing 和本地调用方连接时使用的字段及模块。

## 用户侧转发与鉴权

Auth 的浏览器路由为 `/api/account/billing` 加下表路径。Billing 的入站路由为 `/api/v1` 加同一路径。Auth 从 HttpOnly Cookie 取得当前网页会话，写请求沿用现有 CSRF 校验。Auth 按原 HTTP 动词转发 JSON 和查询串，并透传 `Idempotency-Key` 与 `X-Request-Id`。Billing 负责匹配具体路由、验证查询和请求字段、校验必填幂等键以及返回业务错误。Auth 将服务端取得的中央会话访问凭证作为 `Authorization: Bearer <access token>`，和 `X-Molis-Internal-Secret` 一起发送给 Billing。

| 方法 | 路径 | 访问 |
| --- | --- | --- |
| GET | `/catalog/plans` | 本人、有效团队成员 |
| GET | `/subscriptions` | 本人、有效团队成员 |
| GET | `/orders`、`/orders/:id` | 本人、当前团队 OWNER 或 ADMIN |
| POST | `/orders`、`/orders/:id/mock-pay`、`/orders/:id/refund` | 本人、当前团队 OWNER 或 ADMIN |
| GET | `/credits/balance` | 本人、有效团队成员 |
| GET | `/credits/ledger` | 本人、当前团队 OWNER 或 ADMIN，MEMBER 仅见本人发起的 HOLD、SETTLE、RELEASE、CONSUME |
| POST | `/entitlements/check`（可选） | 本人、有效团队成员 |
| GET | `/seats` | 活跃团队成员；停用团队的 OWNER 或 ADMIN 可只读 |
| POST | `/seats`、`/seats/:userId/revoke` | 活跃团队的 OWNER 或 ADMIN |

用户侧请求的查询参数为 `product=WORK`（缺省 WORK）以及`ownerKind=USER|TENANT`（缺省 USER）。TENANT 必须提供所选 `ownerId`。USER 从鉴权得出本人 ID，客户端若提供 ID 则必须与本人一致。Billing 每次重新校验目标主体及当前团队角色，列表查询先按 product、ownerKind、ownerId 和可见角色过滤。团队管理员可以处理该主体内其他创建者的订单。范围外订单按 404 处理。客户端提交的操作者或角色不构成授权证据。

### 产品直连与停用团队

产品 Host、桌面端或 CLI 使用当前环境的中央 Bearer Token 访问 Billing 公网下的 `GET /api/v1/subscriptions`、`GET /api/v1/credits/balance`、`GET /api/v1/credits/ledger` 和 `POST /api/v1/entitlements/check`。Billing 对这些请求向 Auth 发送 `sessionScope: "ANY"`。订单、套餐、席位、平台审计和 Credit 内部写入继续使用命名入口。公网入口拒绝携带内部共享密钥头的账务请求。

团队停用后，当前 OWNER 和 ADMIN 可以读取订单及明细、订阅、余额和流水。读取余额时只读已入账的当前额度周期，到期后的周期由定时维护处理。普通成员收到 `403 TENANT_DISABLED`，离队或非成员收到 `404 NOT_FOUND`。用户发起的购买、支付和退款要求团队当前为 ACTIVE。Billing v1 目前提供订单、支付与退款记录，独立发票尚无接口或数据模型。

### Auth 桥接

Billing 使用 `AUTH` 绑定分别连接 `molis-auth-test`、`molis-auth-production` 的命名入口 `AuthInternal`。Auth 的 `BILLING` 绑定连接各自环境 Worker 的命名入口 `BillingInternal`。两个方向的 HTTP 请求使用 `X-Molis-Internal-Secret`，值来自同环境的 `MOLIS_INTERNAL_SECRET`，为 32 字节随机值的无 padding base64url 编码。在本地 dev 允许仅从回环访问 Auth `http://127.0.0.1:8787` 和 Billing `http://127.0.0.1:8788`。绑定使用 `https://auth.internal` 和 `https://billing.internal` 作为请求 URL。Worker 通过命名入口隔离用户账务及内部账务路由，并校验共享密钥。公开域名承载探针、独立验签的支付回调和四个产品客户端查询。

| Auth 路由 | 请求 | 成功响应 |
| --- | --- | --- |
| `POST /internal/v1/subjects/verify` | 服务端 Bearer 和共享密钥。JSON `{product:"WORK",scopeId:"subscription-management",owner:{kind,id},sessionScope?,allowDisabledTenant?}`，USER 的 id 可省略 | `data.{userId,displayName,clientId,clientType,applicationId,isConsole,product,owner,role,rolePolicyVersion?}`，团队另含 `tenantStatus` |
| `POST /internal/v1/tenants/members/verify` | 私有绑定与共享密钥，JSON `{tenantId,userIds}`。服务端任务无 Bearer | `data.{tenantId,tenantStatus,activeMembers:[{userId,membershipId,role}]}` |

`subjects/verify` 使用同一次 Auth 一致性读取验证会话与该主体，角色为 `SELF`（USER）或 `OWNER` / `ADMIN` / `MEMBER`（TENANT）。成功响应只用于本次操作。桥接不续活。团队历史接口发送 `allowDisabledTenant: true` 并核对团队状态与当前角色。Billing 在敏感写入和成功收据回放前都使用刚取得的验证结果。Auth 与 Billing 使用各自 D1，权限更新发生在验证返回与账务提交之间时，跨库当前请求无法原子撤回。下一次请求和回放重新验证。Billing 批次独立校验账务并发条件。

### 数据与分页

成功 envelope 为 `{"data":...}`，错误 envelope 为 `{"error":{"code":"...","message":"..."},"requestId":"..."}`，响应头 `X-Request-Id` 与错误正文中的 ID 一致。时间字段是 UTC Unix 毫秒整数。金额、积分及大整数额度使用下述十进制字符串。标识符是字符串。JSON DTO 字段采用 camelCase。下列列表对象为 `data: {items, nextCursor}`，其中 `nextCursor` 可为 null。

- 订单、流水和授权的审计列表使用 `limit` 和 `cursor`。默认 20，允许 1–100，按 `created_at DESC, id DESC` 稳定排序。读取 `limit+1` 条以生成下一页位置，下一页在已过滤范围内使用 `(created_at,id) < (?,?)`。客户端原样带回服务端返回的 cursor。
- 目录返回 `data: {items}`，每项为 `{planId, planVersion, product, ownerKind, name, currency, monthlyPriceMinor, yearlyPriceMinor, monthlyCredits, aiRevenueMinor, entitlements}`。只返回相应主体类型在售的当前版本，按 planId 排序。
- `POST /orders` 请求为 `{planId, interval, billingTimeZone?}`。interval 为 `MONTH` 或 `YEAR`，时区省略时用 Asia/Shanghai。成功是 HTTP 201，响应 data 为 Order。订单详情和续付均使用原订单 ID。支付和退款请求体可省略或为空对象，成功是 HTTP 200，data 为 Order。三个订单写入路由都要求 `Idempotency-Key`。由服务端确定金额、版本、操作者和操作时刻。
- Order 字段为 `{id, product, ownerKind, ownerId, actorUserId, planId, planVersion, interval, currency, amountMinor, monthlyCredits, aiRevenueMinor, billingTimeZone, status, createdAt, paymentExpiresAt, paidAt, refundedAt, servicePeriod, refundable}`。状态为 `PENDING_PAYMENT` / `EXPIRED` / `PAID` / `REFUNDED`。servicePeriod 在支付前为 null，否则为 `{orderId, startsAt, endsAt, revokedAt}`。paidAt、refundedAt、revokedAt 可为 null。退款额为整单 amountMinor。refundable 由服务端时间和状态判定。
- 订阅读取为 `{product, ownerKind, ownerId, billingTimeZone, currentPeriod, futurePeriod, paidThroughAt}`。无有效数据时后四项各按实际情况为 null。两个 Period 字段使用 `{startsAt, endsAt, planId, planVersion, planName, interval, monthlyCredits, aiRevenueMinor, entitlements}`；Order 权限用户另见对应 orderId。
- 余额为 `{product, ownerKind, ownerId, available, granted, reserved, consumed, currentCreditPeriod}`。currentCreditPeriod 为 `{startsAt, expiresAt}` 或 null，查询错误走错误 envelope。流水项为 `{id, kind, creditPeriodId, holdId, deltaGranted, deltaAvailable, deltaReserved, deltaConsumed, deltaExpired, referenceId, actorUserId, callingService, requestId, occurredAt, createdAt}`，可空字段按存储结果返回。权益检查使用相同查询参数和空请求体，见下节。

### 金额与积分精度

- 1 元 = 10 积分 = 1,000,000,000 最小单位。1 积分 = 100,000,000 最小单位。1 micro_cny = 1,000 最小单位。人民币金额以分（minor）计，积分以最小单位（units）计。
- 目录、订单、支付回调、订阅、余额、预扣和结算中的 `*Minor`、`monthlyCredits`、`amount` 及余额各分项均为非负十进制整数字符串。预扣、直扣和每个通用结算段的 `amount` 必须为正。流水 `delta*` 可为负数。审计、日志、成功回执及 402 的分段明细保留相同表示。
- 只接收 ASCII 的 `0` 或无前导零的正整数，负增量以单个 `-` 开头。范围为 0 到 9223372036854775807，带符号增量下限为 -9223372036854775808。JSON 数字、空白、正号、负零、小数、指数及越界输入返回 400 `INVALID_REQUEST`。例如预扣 `{"amount":"10000000000000001"}` 对应 `"deltaAvailable":"-10000000000000001"`。
- 客户端以 BigInt 运算。Worker 以 i128 计算，校验有符号 64 位范围后将十进制 TEXT 参数通过 `CAST(? AS INTEGER)` 存入 D1。读列与金额聚合结果用 `CAST(... AS TEXT)`。无当前周期时余额各项为 `"0"` 且 `currentCreditPeriod` 为 null。读取或累计出错走错误响应。

| 开发套餐 | 月价（元） | 月积分 | monthlyCredits | aiRevenueMinor（月度分） |
| --- | ---: | ---: | ---: | ---: |
| work-personal-sync | 19 | 50 | `"5000000000"` | `"500"` |
| work-personal-pro | 69 | 500 | `"50000000000"` | `"5000"` |
| work-team-starter | 199 | 1,500 | `"150000000000"` | `"15000"` |
| work-team-growth | 499 | 4,000 | `"400000000000"` | `"40000"` |

订单按购买时版本保存每月积分与 AI 收入依据。年付连续 12 期各发完整月额度，每期 AI 面值均为 `aiRevenueMinor`。下单审计 `details.periodRevenueMinor` 按服务期顺序记录订单价的分摊金额字符串。月单只有一项，年单前 11 项各为 `amountMinor div 12`，末期另加 `amountMinor mod 12`。例如 19,000 分分为 11 期 1,583 分和末期 1,587 分。分摊依据不改变支付、退款资格或实际收款状态。

### 托管模型定价 v2026.12

定价源为 `worker/rust/src/core/pricing.rs`，跨仓验收向量见 `worker/tests/fixtures/ai-pricing.json`。全天使用同一组价格，单位为每百万 Token 的 micro_cny。目标毛利 `target_margin_bps=1000`，倍率 `markup_bps=11500`。

| 模型 | 命中输入 | 未命中输入 | 输出 | 默认输出上限 |
| --- | ---: | ---: | ---: | ---: |
| molis/deepseek-flash | 40000 | 2000000 | 8000000 | 16384 |
| molis/deepseek-v4-pro | 300000 | 9000000 | 27000000 | 32768 |

将三类 Token 数分别乘以上表单价后求和，除以 1,000,000，只对总成本向上取整一次得到 `costMicroCny`。零用量成本为零。`requestedUnits = costMicroCny × 1150`。命中 80,000、未命中 20,000、输出 10,000 时，Flash 成本 123200，报价 141680000 最小单位。Pro 成本 474000，报价 545100000 最小单位。

### 套餐资源与团队席位

目录套餐和订阅的当前、未来服务期都有 `entitlements: {syncEnabled, storageLimitBytes, historyRetentionDays, seatLimit}`。目录使用在售版本，服务期通过订单引用原不可变版本。个人版本的 `seatLimit` 为 null。存储字节数、历史保留天数和非空席位上限均为非负十进制整数字符串。关闭同步的版本存储和历史配额均为 `"0"`。已用席位数 `usedSeats` 为当前列表计数。

权益检查返回 `{active, planId, planVersion, endsAt, seatAssigned, entitlements}`。无当前服务期时，`active` 和 `seatAssigned` 为 false，其他字段为 null。团队响应另含 `mySeatAssigned`，只表示经验证的当前成员是否仍有该产品的活跃席位记录，独立于服务期。过期时该字段可为 true，但不授予付费权益。个人响应不含该字段。个人已订阅即拥有权益。团队已订阅但本人无活跃席位时，`active` 仍为 true，`seatAssigned` 为 false，`entitlements` 为 null。产品调用方用 `entitlements !== null` 判断是否取得资源权益。

席位接口要求 `ownerKind=TENANT` 和 `ownerId`，只接收私有入口流量：

| 操作 | 请求与成功响应 |
| --- | --- |
| 查询 | `GET /seats` 返回 `{product,ownerKind,ownerId,subscriptionActive,seatLimit,usedSeats,mySeatAssigned,items}`。普通成员只收到本人席位。停用团队管理员只读已存快照 |
| 分配 | `POST /seats` 接收 `{userId}` 和 `Idempotency-Key`，成功返回 201 和 `{seatId,userId,assignedBy,assignedAt,version}` |
| 回收 | `POST /seats/:userId/revoke` 接收空请求和 `Idempotency-Key`，成功返回 200 及回收后的席位对象，附 `status,revokedBy,revokedReason,revokedAt` |

分配前核实 Auth 的活跃团队与目标成员。D1 提交时按生效服务期的冻结版本核对席位容量，并拒绝重复占用。错误包括 `SUBSCRIPTION_REQUIRED`、`SEAT_ALREADY_ASSIGNED`、`SEAT_LIMIT_REACHED`。Billing 按最多 200 个用户一组向 Auth 核对活跃席位，发现离队后原子回收并写入审计。Billing 存储用户标识，成员姓名和邮箱由 Auth 控制台读取。Auth 与 Billing 使用独立 D1，跨服务权限读取与本地提交之间存在时间窗口。

迁移 `0003_billing_entitlements_and_seats.sql` 为历史套餐版本填充同步关闭与无席位上限的默认值。发布前应确认有无仍在使用旧团队版本的客户。旧版本保留账单和在途预扣，但无法新增席位或新做团队 Credit 消耗。若需继续使用，须为相同套餐发布含席位的新版本，并在新版本服务期生效后分配席位。已有席位分配记录会跨续费保留，容量下降时阻止新增分配，管理员可回收存量席位。

先确认前一批 Auth 私有成员核对接口已在目标环境可用，再执行 Billing 迁移和部署，最后更新 Auth 控制台。Billing 先上线可服务原控制台的账务接口。控制台新增资源字段依赖 Billing 版本升级。

### 平台审计

| 方向 | 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| 平台服务端 → `BillingInternal` | `GET /internal/v1/audit-events` | `Authorization: Bearer <access token>`、`X-Molis-Internal-Secret`，可选 `X-Request-Id`、`limit`、`cursor` | `200 {"data":{"items":[...],"nextCursor":null}}`，有后续记录时 `nextCursor` 为字符串 |
| Billing → `AuthInternal` | `POST /internal/v1/platform/audit/authorize` | 同一服务端 Bearer、共享密钥、请求 ID，JSON `{}` | `200 {"data":{"userId":"user-id","permission":"AUDIT_READ"}}` |

Billing 每页都向 Auth 复核会话和平台 `AUDIT_READ`。Auth 授权端须在同一次 D1 一致性读取中检查会话、客户端和该用户的有效平台权限，沿用桥接的验票及客户端规则且不更新 `last_active_at`。调用者提供的角色、权限和主体字段不参与授权。团队角色本身不授予平台审计访问。线上走同环境私有 Service Binding，本地走配置的回环通道。用户 BFF `/api/account/billing/*` 无此转发。Auth `GET /api/v1/platform/audit-events` 继续查询 `auth_management_audit` 并使用原合同。

审计列表从 Billing D1 的 `billing_audit` 跨主体分页，查询参数、顺序和游标沿用上节。每项为 `{id, callingService, actorUserId, operation, targetId, product, ownerKind, ownerId, requestId, details, createdAt}`。`details` 返回已写入的 JSON 值，系统操作的 `actorUserId` 为 null。

分页参数无效返回 `400 INVALID_REQUEST`。缺少会话凭证返回 `401 UNAUTHENTICATED`，会话失效返回 `401 SESSION_EXPIRED`，缺平台审计权限返回 `403 FORBIDDEN`。公网入口或错误内部密钥返回 `404 NOT_FOUND`。Auth 的绑定、授权路由或其响应不可用返回 `503 AUTH_UNAVAILABLE`，Billing 的内部密钥配置或 D1 不可用返回 `503 BILLING_UNAVAILABLE`。

### 后端账务与支付回调

- 可信调用方经 Service Binding + 共享密钥调用 `POST /internal/v1/credits/holds`、`/internal/v1/credits/holds/:id/renew`、`/internal/v1/credits/holds/:id/settle`、`/internal/v1/credits/holds/:id/release`、`/internal/v1/credits/consume`、`/internal/v1/credits/adjust-refund`。Auth BFF 路由表不包含这些路径。每个请求带 `callingService`、`actorUserId`、`product`、`owner: {kind,id}`、`referenceId`、`occurredAt` 和幂等请求头。调用者对其产品操作及金额负责，账务模块复核主体、任务引用和余额。新建预扣和直扣通过 Auth 核对团队当前为 ACTIVE 且操作者仍为活跃成员，再在 D1 提交点校验活跃席位。缺少席位返回 403 `SEAT_REQUIRED`。已有预扣即使在团队停用后也可以结算、续期和释放，依据原预扣的账务主体、调用服务、操作者和任务引用校验。预扣/直扣携带 `amount`，预扣的 `expiresAt` 可选，缺省为服务端当前时间加 180,000ms。内部写入要求 application/json，正文上限 16 KiB。每次通用结算最多 16 段。结算提交 `segments: [{occurredAt, amount}]`，释放定位原 hold 并释放剩余预留。预扣成功为 201，返回 `data: {hold, remainingAvailable, abusePolicy}`；余额不足返回 402 `INSUFFICIENT_CREDITS`，`data.available` 为当前周期可用余额十进制字符串或 `"0"`。结算、释放、续期成功为 200，返回 `data: {hold, settledSegments}`，直扣的 hold 为 null。Hold 的公共字段为 `{id, creditPeriodId, referenceId, status, amount, reserved, settled, released, expired, expiresAt, renewCount}`。settledSegments 记录实际用量落账段，释放与续期时为空。

### AI 预扣续期、单次封顶结案与防刷

- 所有申请时间、结算发生时间及采购发生时间允许最多 5,000ms 的未来时钟偏差（`occurredAt` 上界为服务端时间加 5,000ms）；该容差不放宽冻结过期判定、周期归属或退款生效边界。
- `POST /internal/v1/credits/holds/:id/renew` 接收与预扣相同的身份字段（`callingService`、`actorUserId`、`product`、`owner`、`referenceId`、`occurredAt`）与 `Idempotency-Key: {referenceId}.renew.{seq}`。`seq` 从 1 开始逐个递增，必须等于 `renewCount + 1`；格式错误返回 400 `INVALID_REQUEST`，顺序冲突、冻结已过期或非 OPEN 返回 409 `VERSION_CONFLICT`。成功续期仅在原冻结为 OPEN 且 `now < expiresAt` 时生效，新 `expiresAt = min(now + 180,000, created_at + 900,000)`，`renewCount` 加 1，最多 15 次；回执按幂等键重放原响应。
- `POST /internal/v1/credits/holds/:id/settle` 保留 `segments` 通用合同，新增互斥的 `mode: "CAP_TO_HOLD"` 合同。`CAP_TO_HOLD` 请求体为 `{callingService, actorUserId, product, owner, referenceId, occurredAt, mode: "CAP_TO_HOLD", requestedUnits, procurement}`，不得同时出现 `segments`；`requestedUnits` 为规范化非负十进制字符串（允许 `"0"`）。
- `procurement` 字段为 `{attemptId, taskId?, promptId, provider, model, upstreamRequestId?, pricingVersion, usageSource, attribution, estimatedInputTokens, estimatedOutputTokens, inputHitTokens, inputMissTokens, outputTokens, costMicroCny, holdOverrunMicroCny, abortRiskMicroCny, faultReason?, occurredAt?}`；所有 Token 数与 micro_cny 金额使用规范化非负十进制字符串，`pricingVersion` 必须为 `v2026.12`，`model` 必须为已发布的托管模型。`usageSource` 为 `OFFICIAL` / `PARTIAL_OFFICIAL` / `FALLBACK_ESTIMATE` / `ZERO`，`attribution` 为 `USER` / `PLATFORM_FAULT` / `HOLD_OVERRUN` / `ZERO_COST`。`USER` 要求 `0 < requestedUnits <= 原 reserved` 且超冻为 0；`HOLD_OVERRUN` 要求 `requestedUnits > 原 reserved` 且 `holdOverrunMicroCny > 0`；`ZERO_COST` 与 `PLATFORM_FAULT` 要求 `requestedUnits = "0"`，平台故障另要求 `usageSource = "ZERO"`；`usageSource = "ZERO"` 只能搭配 `PLATFORM_FAULT` 或 `ZERO_COST`。
- 有效 OPEN 冻结的 `CAP_TO_HOLD` 在同一 D1 批次内完成：按事务前 `reserved` 计算 `settled = min(requestedUnits, reserved)`、`released = reserved - settled`，更新冻结为 CLOSED 清零 reserved，退回原周期余量并增加 consumed，追加 `SETTLE`（实扣）和 `RELEASE`（退余）流水，写入 `billing_ai_procurement`（`reservedUnits`/`billedUnits`/`releasedUnits` 由服务端按该冻结计算）、审计、`billing_abuse_state` 与幂等回执。成功返回 `data: {hold, settledSegments, procurement}`；零额结案仍写采购明细并释放全部冻结，`settledSegments` 为空。不追加扣款，不从新周期或可用钱包补扣。
- 幂等按 `Idempotency-Key` 回执与由 `attemptId` 派生的持久审计锚点恢复：重复提交与响应丢失时回放原回执，同一 `attemptId` 或幂等键携带不同载荷返回 409 `IDEMPOTENCY_CONFLICT`。并发续期与结案通过冻结版本守卫串行化，结案后到达的迟到续期返回 409。
- 冻结已过期、已关闭或原周期已结束时，`CAP_TO_HOLD` 不复活冻结、不写采购、不记流水、不调整防刷状态，只写入 `billing.credit.settle.reconciled` 审计与对账日志，并返回 200 `data: {hold, settledSegments: [], procurement: null, reconciled: true, reconciliationReason: "HOLD_EXPIRED"|"HOLD_CLOSED"|"PERIOD_EXPIRED"}`；相同请求重放原结果。
- 防刷状态按 `(owner_kind, owner_id, actor_user_id)` 唯一记录，按 Asia/Shanghai 自然日累计 `day_key` 与 `dailyRiskMicroCny`。`attribution = PLATFORM_FAULT` 完全不计入且不清除连续计数；其他调用中，异常断流（`abortRiskMicroCny > 0`，或 `USER` 归因搭配 `FALLBACK_ESTIMATE`/`PARTIAL_OFFICIAL`）使 `consecutiveAborts` 加 1 并累加当日风险，正常完整调用清零 `consecutiveAborts`；跨日重置当日风险。`consecutiveAborts >= 3` 或 `dailyRiskMicroCny >= 1,000,000` 时置为 `LIMITED` / `FORCE_NON_STREAM_AND_CAP_INPUT` 并记录触发时间与原因。预扣响应中的 `abusePolicy` 取当前策略，缺省为 `NORMAL`。
- 跨期结算第二段余额不足时，402 的 data 包含 `settledSegments` 和 `failedSegment`，各段至少包含 `occurredAt`、`amount`，成功段包含 ledgerId。旧段先独立提交，重试按已落账的段复用结果。
- `POST /api/v1/webhooks/:provider` 由支付适配器校验原始请求签名，持久事件键为 `(provider, external_event_id)`，规范化摘要包含类型、提供方支付 ID、订单、金额和币种。确认与回调复用相同的履约结果。已验签的渠道支付或退款事件按订单与渠道合同处理，团队停用后也可入账。已持久化的同一事件仍可返回原回执。持久事件冲突返回 409。

### 模拟支付手续费、收入依据与守恒调账

- mock-payment 支付成功按订单 `amountMinor` 的 0.6% 以整数四舍五入（half up）计算人民币分手续费，写入 `billing_payment_event.fee_minor`。只有实际完成该次支付的持久事件记录手续费；同一支付事件的重复通知直接返回原回执，同一支付的后续替代通知只重放履约结果且 `fee_minor = 0`，退款事件 `fee_minor = 0`，重复事件不重复计费。支付和退款审计 `details` 包含 `feeMinor` 以及冻结的订单收入依据 `aiRevenueMinor`、`periodRevenueMinor`。
- 订单在创建时从不可变套餐版本冻结 `amountMinor`、`monthlyCredits`、`aiRevenueMinor` 与 `interval`；之后套餐改版、停售、支付或退款均不改变该收入依据。年单 `periodRevenueMinor` 按 12 期均摊，前 11 期为 `amountMinor div 12`，末期另加 `amountMinor mod 12`，合计守恒。
- `POST /internal/v1/credits/adjust-refund` 走私有入口与共享密钥，要求 `Idempotency-Key`，请求体为 `{callingService, actorUserId, product, owner, referenceId, occurredAt, attemptId, reason, diffUnits, bugConfirmed?}`。`diffUnits` 为已证实的多扣金额 X，必须是正的规范化十进制字符串且不超过原采购 `billed_units`；`reason` 为 1 至 128 个可打印字符；`bugConfirmed` 缺省为 false。原采购按 `attemptId` 与请求主体匹配，不匹配返回 404 `NOT_FOUND`。
- 任一条件成立即处置为 `REFUNDED`：X 达到 `5000000` 最小单位（0.05 积分）；X 相对原采购 `billed_units` 达到 1%（以整数交叉乘法 `X × 100 >= billed_units` 判断，零实扣不计算比例、不除零）；或 `bugConfirmed = true`。零实扣或 X 超过 `billed_units` 返回 400 `INVALID_REQUEST`。不满足门槛时写 `AUDIT_ONLY`，不记流水、不修改周期。`diffBps = floor(X × 10000 / billed_units)`，`month` 取原采购 `occurredAt` 的 Asia/Shanghai 自然月。
- 原周期为 `ACTIVE` 且未过期时，在原周期写 `ADJUST_REFUND` 流水：`delta_available = +X`、`delta_consumed = −X`、其余增量为 0，周期 `available +X`、`consumed −X`。原周期已过期或已撤销时，向主体当前活跃周期补入 `granted +X`、`available +X`，流水 `delta_granted = +X`、`delta_available = +X`、其余增量为 0。没有可用活跃周期时返回 409 `ADJUST_REFUND_INCOMPLETE`（`data` 包含 `attemptId`、`reason`、`month`、`diffUnits`、`diffBps`、`originalCreditPeriodId`、`incomplete: "NO_ACTIVE_CREDIT_PERIOD"`、`retryable: true`），只写入 `billing.credit.adjust_refund.incomplete` 审计而不写差异、流水或回执，保留原幂等键可在后续周期可用时重试，不伪造成功。
- 调账成功返回 `data: {attemptId, reason, month, diffUnits, diffBps, disposition, refundLedgerId, originalCreditPeriodId, appliedCreditPeriodId, appliedTo, refundedUnits}`；`appliedTo` 为 `ORIGINAL_PERIOD` / `CURRENT_PERIOD`，`AUDIT_ONLY` 时为 null；`refundedUnits` 为该采购累计已退款金额。审计、周期变化、`billing_reconciliation_diff` 记录、`ADJUST_REFUND` 流水和幂等回执在同一 D1 批次提交，并按 `(attempt_id, reason)`、派生审计锚点与幂等键防重；同一载荷重放原响应，不同载荷返回 409 `IDEMPOTENCY_CONFLICT`。累计退款（含本次）不得超过原 `billed_units`，超过返回 400 `INVALID_REQUEST` 且不产生部分退款。
- 配置或响应异常统一映射为 `503 AUTH_UNAVAILABLE` 或 `503 BILLING_UNAVAILABLE`。非私有入口或错误内部密钥在 Billing 返回 404。账务响应由 `http::json_response` 统一添加 no-store 和安全响应头。运行探针保留既有响应。

## Billing 模块

工作代码位于 `worker/rust/src/`。各目录的 `mod.rs` 声明子模块并重导出入口。

| 路径 | 职责 |
| --- | --- |
| `lib.rs`、`app.rs` | Worker 请求和定时入口、路由、请求上下文、响应与日志 |
| `core/` | HTTP、身份、D1、幂等、分页、日历与就绪检查 |
| `audit/query.rs`、`catalog/repository.rs` | 审计分页、套餐目录与报价 |
| `orders/service.rs`、`orders/model.rs`、`orders/revenue.rs`、`orders/payments/` | 下单、订单与订阅数据、收入依据分摊、支付和退款 |
| `credit/api.rs`、`credit/model.rs`、`credit/snapshot.rs`、`credit/periods.rs`、`credit/cleanup.rs` | 余额、流水、额度周期与定期清理 |
| `credit/mutations/`、`credit/sql/` | 预扣、释放、结算、守恒调账及查询计划验收共用的 SQL |
| `seats/` | 订阅容量、席位分配、回收和成员离队对账 |
| `maintenance/runner.rs` | 定时维护编排、批量上限与运行时限 |
| `testing/hooks.rs`、`testing/credit_fixture.rs` | `test-fixture` 构建专用的路由、时钟与故障注入 |
| `runtime/` | Worker 绑定与 JS 运行时桥接 |

- `identity::authorize_user` 对目标调用 subjects/verify，并执行路由对应的活跃主体、历史读取或管理授权。`VerifiedUser::ledger_actor_filter` 提供成员可见性过滤所需的 actor。在服务绑定缺失或密钥缺失时封闭失败。
- `audit::handle` 在私有入口校验共享密钥，经 `identity::authorize_platform_audit` 检查平台权限后使用 `billing_audit_page` 索引读取分页。
- `catalog::find_quote` 供订单节点查当前在售版本。创建订单在同一批次复核 current_version/sale_status，按该版本冻结 amount_minor、currency、monthly_credits、ai_revenue_minor、interval。支付后继续按已冻结版本履约。
- `calendar::purchase_period` 共用首购/过期重买、月转年、年转月安排。订阅保存 anchor_at 和 billing_time_zone，每单服务期保存 month_offset、month_count 与起止 UTC 毫秒。Credit 用 `calendar::boundary_at` 从原锚点推算月边界，账务读取用 `covers`、退款用 `refund_allowed`。
- `storage::guard` 将 SQL 布尔条件作为同一原子 batch 内的断言。用 `storage::commit` 提交 guard、余额或状态更新、审计、流水和收据。Guard 失败会回滚整批，业务模块回读最新状态区分过期、已购未来一期和版本冲突。禁止用批次外预读代替提交点条件。
- `idempotency::ReceiptKey` 按调用服务、操作者和主体隔离键。同一作用域的活跃键只能用于同一路由，结算分段共享该路由。调用 `request_hash` 传入该键的作用域、明确目标 ID 和规范化业务参数。先鉴权，再查收据，摘要相同回放原状态和响应，摘要不同冲突。并发提交时将 guard、业务结果、审计和收据插入置于同一批次，竞争失败后回读收据。若匹配则用存储的状态和 JSON envelope 回放，若无收据再按提交点业务条件处理。清理按 expires_at 进行，事件去重行独立保留。
- `pagination::Page` 解析分页参数，`pagination::Cursor` 提供绑定顺序所需的创建时间和 ID。
- SQL 表结构及索引在 `worker/migrations/`。Credit 周期行与 hold 行的计数约束求和守恒。流水 `delta_*` 以周期为键求和可重建余额和消费。GRANT、EXPIRE、REVOKE 各周期最多一条。服务期的撤销时间保存为 revoked_at，后续重新购买可复用该月偏移。未来一期库存由下单支付的提交点 guard 检查，未支付订单不占库存。

### 审计操作

| 动作 | operation |
| --- | --- |
| 分配、手动回收、离队自动回收席位 | `billing.seat.assign`、`billing.seat.revoke`、`billing.seat.reconcile` |
| 创建、支付、退款、超时关闭订单 | `billing.order.create`、`billing.order.pay`、`billing.order.refund`、`billing.order.expire` |
| 发放、归档额度 | `billing.credit.grant`、`billing.credit.expire` |
| 预扣、预扣超时、预扣续期 | `billing.credit.hold`、`billing.credit.hold.timeout`、`billing.credit.hold.renew` |
| 迟到结案对账 | `billing.credit.settle.reconciled` |
| 结算（通用分段与 CAP_TO_HOLD）、主动释放、直扣 | `billing.credit.settle`、`billing.credit.release`、`billing.credit.consume` |
| 守恒调账、调账未完成记录 | `billing.credit.adjust_refund`、`billing.credit.adjust_refund.incomplete` |
