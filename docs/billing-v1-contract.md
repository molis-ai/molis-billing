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

成功 envelope 为 `{"data":...}`，错误 envelope 为 `{"error":{"code":"...","message":"..."},"requestId":"..."}`，响应头 `X-Request-Id` 与错误正文中的 ID 一致。时间字段是 UTC Unix 毫秒整数，金额是币种的最小货币单位整数，Credit 是整数。标识符是字符串。JSON DTO 字段采用 camelCase。下列列表对象为 `data: {items, nextCursor}`，其中 `nextCursor` 可为 null。

- 订单、流水和授权的审计列表使用 `limit` 和 `cursor`。默认 20，允许 1–100，按 `created_at DESC, id DESC` 稳定排序。读取 `limit+1` 条以生成下一页位置，下一页在已过滤范围内使用 `(created_at,id) < (?,?)`。客户端原样带回服务端返回的 cursor。
- 目录返回 `data: {items}`，每项为 `{planId, planVersion, product, ownerKind, name, currency, monthlyPriceMinor, yearlyPriceMinor, monthlyCredits}`。只返回相应主体类型在售的当前版本，按 planId 排序。
- `POST /orders` 请求为 `{planId, interval, billingTimeZone?}`。interval 为 `MONTH` 或 `YEAR`，时区省略时用 Asia/Shanghai。成功是 HTTP 201，响应 data 为 Order。订单详情和续付均使用原订单 ID。支付和退款请求体可省略或为空对象，成功是 HTTP 200，data 为 Order。三个订单写入路由都要求 `Idempotency-Key`。由服务端确定金额、版本、操作者和操作时刻。
- Order 字段为 `{id, product, ownerKind, ownerId, actorUserId, planId, planVersion, interval, currency, amountMinor, monthlyCredits, billingTimeZone, status, createdAt, paymentExpiresAt, paidAt, refundedAt, servicePeriod, refundable}`。状态为 `PENDING_PAYMENT` / `EXPIRED` / `PAID` / `REFUNDED`。servicePeriod 在支付前为 null，否则为 `{orderId, startsAt, endsAt, revokedAt}`。paidAt、refundedAt、revokedAt 可为 null。退款额为整单 amountMinor。refundable 由服务端时间和状态判定。
- 订阅读取为 `{product, ownerKind, ownerId, billingTimeZone, currentPeriod, futurePeriod, paidThroughAt}`。无有效数据时后四项各按实际情况为 null。两个 Period 字段使用 `{startsAt, endsAt, planId, planVersion, planName, interval, monthlyCredits}`；Order 权限用户另见对应 orderId。
- 余额为 `{product, ownerKind, ownerId, available, granted, reserved, consumed, currentCreditPeriod}`。currentCreditPeriod 为 `{startsAt, expiresAt}` 或 null，查询错误走错误 envelope。流水项为 `{id, kind, creditPeriodId, holdId, deltaGranted, deltaAvailable, deltaReserved, deltaConsumed, deltaExpired, referenceId, actorUserId, callingService, requestId, occurredAt, createdAt}`，可空字段按存储结果返回。权益检查使用相同查询参数和空请求体，见下节。

### 套餐资源与团队席位

目录套餐和订阅的当前、未来服务期都有 `entitlements: {syncEnabled, storageLimitBytes, historyRetentionDays, seatLimit}`。目录使用在售版本，服务期通过订单引用原不可变版本。个人版本的 `seatLimit` 为 null。关闭同步的版本存储和历史配额均为 0。默认开发目录提供两个个人套餐和两个团队套餐，Credit 按 1 CNY = 1,000 Credits 的精度配置，历史 Credit 整数维持原值。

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

- 可信调用方经 Service Binding + 共享密钥调用 `POST /internal/v1/credits/holds`、`/internal/v1/credits/holds/:id/settle`、`/internal/v1/credits/holds/:id/release`、`/internal/v1/credits/consume`。Auth BFF 路由表不包含这些路径。每个请求带 `callingService`、`actorUserId`、`product`、`owner: {kind,id}`、`referenceId`、`occurredAt` 和幂等请求头。调用者对其产品操作及金额负责，账务模块复核主体、任务引用和余额。新建预扣和直扣通过 Auth 核对团队当前为 ACTIVE 且操作者仍为活跃成员，再在 D1 提交点校验活跃席位。缺少席位返回 403 `SEAT_REQUIRED`。已有预扣即使在团队停用后也可以结算和释放，依据原预扣的账务主体、调用服务、操作者和任务引用校验。预扣/直扣携带 `amount`，预扣携带 `expiresAt`。内部写入要求 application/json，正文上限 16 KiB。每次结算最多 16 段。结算提交 `segments: [{occurredAt, amount}]`，释放定位原 hold 并释放剩余预留。预扣成功为 201，返回 data.hold。结算、释放、直扣成功为 200，返回 `data: {hold, settledSegments}`，直扣的 hold 为 null。Hold 的公共字段为 `{id, creditPeriodId, referenceId, status, amount, reserved, settled, released, expired, expiresAt}`。settledSegments 记录实际用量落账段，释放时为空。
- 跨期结算第二段余额不足时，402 的 data 包含 `settledSegments` 和 `failedSegment`，各段至少包含 `occurredAt`、`amount`，成功段包含 ledgerId。旧段先独立提交，重试按已落账的段复用结果。
- `POST /api/v1/webhooks/:provider` 由支付适配器校验原始请求签名，持久事件键为 `(provider, external_event_id)`，规范化摘要包含类型、提供方支付 ID、订单、金额和币种。确认与回调复用相同的履约结果。已验签的渠道支付或退款事件按订单与渠道合同处理，团队停用后也可入账。已持久化的同一事件仍可返回原回执。持久事件冲突返回 409。
- 配置或响应异常统一映射为 `503 AUTH_UNAVAILABLE` 或 `503 BILLING_UNAVAILABLE`。非私有入口或错误内部密钥在 Billing 返回 404。账务响应由 `http::json_response` 统一添加 no-store 和安全响应头。运行探针保留既有响应。

## Billing 模块

工作代码位于 `worker/rust/src/`。各目录的 `mod.rs` 声明子模块并重导出入口。

| 路径 | 职责 |
| --- | --- |
| `lib.rs`、`app.rs` | Worker 请求和定时入口、路由、请求上下文、响应与日志 |
| `core/` | HTTP、身份、D1、幂等、分页、日历与就绪检查 |
| `audit/query.rs`、`catalog/repository.rs` | 审计分页、套餐目录与报价 |
| `orders/service.rs`、`orders/model.rs`、`orders/payments/` | 下单、订单与订阅数据、支付和退款 |
| `credit/api.rs`、`credit/model.rs`、`credit/snapshot.rs`、`credit/periods.rs`、`credit/cleanup.rs` | 余额、流水、额度周期与定期清理 |
| `credit/mutations/`、`credit/sql/` | 预扣、释放、结算及查询计划验收共用的 SQL |
| `seats/` | 订阅容量、席位分配、回收和成员离队对账 |
| `maintenance/runner.rs` | 定时维护编排、批量上限与运行时限 |
| `testing/hooks.rs`、`testing/credit_fixture.rs` | `test-fixture` 构建专用的路由、时钟与故障注入 |
| `runtime/` | Worker 绑定与 JS 运行时桥接 |

- `identity::authorize_user` 对目标调用 subjects/verify，并执行路由对应的活跃主体、历史读取或管理授权。`VerifiedUser::ledger_actor_filter` 提供成员可见性过滤所需的 actor。在服务绑定缺失或密钥缺失时封闭失败。
- `audit::handle` 在私有入口校验共享密钥，经 `identity::authorize_platform_audit` 检查平台权限后使用 `billing_audit_page` 索引读取分页。
- `catalog::find_quote` 供订单节点查当前在售版本。创建订单在同一批次复核 current_version/sale_status，按该版本冻结 amount_minor、currency、monthly_credits、interval。支付后继续按已冻结版本履约。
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
| 预扣、预扣超时 | `billing.credit.hold`、`billing.credit.hold.timeout` |
| 结算、主动释放、直扣 | `billing.credit.settle`、`billing.credit.release`、`billing.credit.consume` |
