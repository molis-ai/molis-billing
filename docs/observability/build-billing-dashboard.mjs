import { writeFileSync } from 'node:fs'

const dashboardUid = 'molis-billing-observability-v2'
const source = '${datasource}'
const range = '$__range'
const activityWindow = '$__auto'
const env = '"${env:raw}"'
const panels = {}

function logs(event, fields = [], { billing = false, requestId = false } = {}) {
  const worker = billing ? 'molis-(auth|billing)-(production|test)' : 'molis-billing-(production|test)'
  const service = billing ? 'molis-auth|molis-billing' : 'molis-billing'
  const extract = [
    'app_service="service"', 'app_env="env"', 'app_event="event"', 'app_schema="schema"',
    ...fields.map((field) => `${field}="${field}"`),
  ]
  return [
    `{service_name=~".+"} ${requestId ? '|= ${request_id:doublequote}' : `|~ "${event}"`}`,
    `| cloudflare_script_name=~"${worker}"`,
    '| json cf_message="message"',
    '| line_format `{{ .cf_message | default (__line__) }}`',
    '| drop cf_message',
    `| json ${extract.join(', ')}`,
    `| __error__="" | app_service=~"${service}" | app_env=${env} | app_schema="1"`,
    ...(requestId ? ['| request_id=~".+" | request_id=${request_id:doublequote}'] : [`| app_event=~"${event}"`]),
  ].join('\n')
}

function stream(event, fields, filter = '') {
  return `${logs(event, fields)}${filter ? `\n${filter}` : ''}`
}

function aggregate(base, { group = [], window = range, operation = 'count_over_time' } = {}) {
  return `sum${group.length ? ` by (${group.join(', ')})` : ''} (${operation}(\n${base}\n${group.length ? `| keep ${group.join(', ')}\n` : '| keep app_service\n'}[${window}]))`
}

function percentile(base, field, group, q, window = range) {
  return `quantile_over_time(${q},\n${base}\n| keep ${[...group, field].join(', ')}\n| unwrap ${field} | __error__=""\n[${window}]) by (${group.join(', ')})`
}

function ratio(good, all, empty = 'vector(0)') {
  return `((${good}) or (${empty})) / (${all})`
}

function query(expr, legendFormat, queryType = 'range') {
  return { expr, ...(legendFormat ? { legendFormat } : {}), queryType }
}

function instant(expr, legend) { return query(expr, legend, 'instant') }

const standard = {
  timeseries: { legend: { displayMode: 'list', placement: 'bottom', showLegend: true, calcs: [] }, tooltip: { mode: 'multi', sort: 'desc' } },
  stat: { orientation: 'auto', textMode: 'value', colorMode: 'value', graphMode: 'none', justifyMode: 'center', reduceOptions: { calcs: ['lastNotNull'], values: false } },
  table: { showHeader: true, cellHeight: 'sm' },
  piechart: { pieType: 'donut', displayLabels: ['percent'], legend: { displayMode: 'table', placement: 'bottom', showLegend: true, values: ['value', 'percent'] }, reduceOptions: { calcs: ['lastNotNull'], values: false } },
  bargauge: { orientation: 'horizontal', displayMode: 'basic', textMode: 'value_and_name', namePlacement: 'left', showUnfilled: true, reduceOptions: { calcs: ['lastNotNull'], values: false } },
  logs: { showTime: true, showLabels: false, showCommonLabels: false, wrapLogMessage: true, enableLogDetails: true, sortOrder: 'Ascending', dedupStrategy: 'none', prettifyLogMessage: true },
}

function panel(key, title, kind, description, queries, { unit, thresholds, overrides = [], options = {}, transformations = [], subtitle } = {}) {
  const id = Object.keys(panels).length + 1
  const plugin = kind
  const isSeries = kind === 'timeseries'
  panels[key] = { kind: 'Panel', spec: {
    id, title, description, ...(subtitle ? { subtitle } : {}), links: [],
    data: { kind: 'QueryGroup', spec: {
      queries: queries.map((spec, index) => ({ kind: 'PanelQuery', spec: {
        refId: String.fromCharCode(65 + index), hidden: false,
        query: { kind: 'DataQuery', group: 'loki', version: 'v0', datasource: { name: source }, spec: { editorMode: 'code', ...spec } },
      } })),
      transformations: transformations.map(({ kind, options }) => ({ kind: 'Transformation', group: kind, spec: { options } })),
      queryOptions: { maxDataPoints: 360 },
    } },
    vizConfig: { kind: 'VizConfig', group: plugin, version: '13.0.0', spec: {
      options: { ...standard[kind], ...options },
      fieldConfig: { defaults: {
        ...(unit ? { unit } : {}),
        ...(kind === 'bargauge' ? { displayName: '${__field.name}' } : {}),
        noValue: '—',
        color: { mode: thresholds ? 'thresholds' : 'palette-classic' },
        ...(isSeries ? { custom: { drawStyle: 'line', lineInterpolation: 'linear', lineWidth: 2, fillOpacity: 12, showPoints: 'never', spanNulls: false } } : {}),
        ...(thresholds ? { thresholds: { mode: 'absolute', steps: thresholds } } : {}),
      }, overrides },
    } },
  } }
  return key
}

const green = (value = null) => ({ color: 'green', value })
const red = (value = null) => ({ color: 'red', value })
const warning = (value) => ({ color: 'orange', value })
const labelOverride = (name, ...properties) => ({ matcher: { id: 'byName', options: name }, properties: properties.map(([id, value]) => ({ id, value })) })
const tableLabels = [{ kind: 'labelsToFields', options: { mode: 'columns' } }, { kind: 'merge', options: {} }]
const categories = [
  { kind: 'filterFieldsByName', options: { exclude: { names: ['Time'] } } },
  { kind: 'rowsToFields', options: { mappings: [{ fieldName: 'category', handlerKey: 'field.name' }] } },
]
const categoryGroup = { group: ['category'] }
const withCategory = (base, template) => base + '\n| label_format category=`' + template + '`'
const metricColumns = (displayNames) => [...tableLabels, {
  kind: 'organize',
  options: {
    excludeByName: { Time: true },
    indexByName: Object.fromEntries(Object.keys(displayNames).map((name, index) => [name, index])),
    renameByName: displayNames,
  },
}]
const coreRouteFilter = '| route!~"/api/v1/(health|readiness)"'
const http = logs('billing[.]http[.]request', ['method','route','status','error_code','duration_ms'])
const core = http + '\n' + coreRouteFilter
const serverErrors = core + ' | status=~"5[0-9]{2}"'
const orders = logs('billing[.]order[.]event', ['action','provider','outcome','error_code'])
const paid = orders + ' | action="paid"'
const credits = logs('billing[.]credit[.]event', ['action','outcome','error_code','amount'])
const committedCredits = credits + ' | outcome="success"'
const upstream = logs('billing[.]upstream[.]request', ['upstream','action','status','outcome','error_code','duration_ms'])
const authorizeUser = upstream + ' | action="authorize_user"'
const maintenance = logs('billing[.]maintenance', ['duration_ms','budget_exhausted'])
const maintenanceFailures = logs('billing[.]maintenance[.]failure', ['task','code'])
const windowed = { window: activityWindow }
const maintenanceMax = (window) => `max_over_time(\n${maintenance}\n| keep duration_ms | unwrap duration_ms | __error__="" [${window}])`
const usage = (base, field, group, window) =>
  `sum by (${group}) (sum_over_time(\n${base}\n| keep ${group}, ${field} | unwrap ${field} | __error__="" [${window}]))`

panel('kpi-availability', '核心 API 可用率', 'stat', '按 2xx、3xx 和 5xx 计算，排除探针和 4xx。', [
  instant(`1 - (${ratio(aggregate(serverErrors), aggregate(core + ' | status=~"[235][0-9]{2}"'))})`),
], { unit:'percentunit', thresholds:[red(), warning(0.99), green(0.999)] })
panel('kpi-errors', '5xx 请求错误数', 'stat', '当前时间窗口内的所有 5xx 响应。', [
  instant(`${aggregate(http + ' | status=~"5[0-9]{2}"')} or vector(0)`),
], { unit:'short', thresholds:[green(), warning(6), red(11)] })
panel('kpi-payment', '订单支付成功率', 'stat', '按支付结果统计，回执重放不重复计数。', [
  instant(ratio(aggregate(paid + ' | outcome="success"'), aggregate(paid))),
], { unit:'percentunit', thresholds:[red(), warning(0.95), green(0.99)] })
panel('kpi-auth', 'Auth 鉴权依赖 P95', 'stat', '仅统计用户主体鉴权。', [
  instant(percentile(authorizeUser, 'duration_ms', ['upstream'], 0.95)),
], { unit:'ms', thresholds:[green(), warning(750), red(2000)] })
panel('kpi-maintenance', 'Cron 维护最长耗时', 'stat', '近两小时最长一次运行耗时。', [
  instant(maintenanceMax('2h')),
], { unit:'ms', thresholds:[green(), warning(6000), red(8000)] })

const paymentAttempts = aggregate(paid, windowed)
panel('b1', '订单全生命周期与支付成功率', 'timeseries', '按已提交的订单状态计数。右轴显示支付成功率。', [
  query(aggregate(orders + ' | outcome="success"', { ...windowed, group:['action'] }), '{{action}}'),
  query(ratio(aggregate(paid + ' | outcome="success"', windowed), paymentAttempts), '支付成功率'),
], { overrides:[labelOverride('支付成功率',['unit','percentunit'],['custom.axisPlacement','right'],['max',1])] })
panel('b2', '订单与退款失败原因', 'bargauge', '按动作及错误码统计前十。', [
  instant(`topk(10, ${aggregate(withCategory(orders + ' | outcome="failed"', '{{ .action }} · {{ .error_code }}'), categoryGroup)})`),
], { transformations:categories })
panel('b3', 'Credits 变更次数与额度', 'timeseries', '分别统计已提交变更的次数与非负额度。', [
  query(aggregate(committedCredits, { ...windowed, group:['action'] }), '{{action}} · 次数'),
  query(usage(committedCredits, 'amount', 'action', activityWindow), '{{action}} · 额度'),
], { overrides:[{ matcher:{ id:'byRegexp', options:'/额度$/' }, properties:[{ id:'custom.axisPlacement', value:'right' }] }] })
panel('b4', 'Credits 预占超时与周期过期', 'timeseries', '显示已生效超时及过期次数。', [
  query(aggregate(committedCredits + ' | action=~"hold_timeout|expire"', { ...windowed, group:['action'] }), '{{action}}'),
])
const entitlement = logs('billing[.]entitlement[.]checked', ['allowed','reason'])
const webhook = logs('billing[.]webhook[.]event', ['provider','outcome','error_code'])
panel('b5', '权益校验通过率与拒绝原因、Webhook 接收状态', 'timeseries', '右轴显示权益校验通过率。', [
  query(ratio(aggregate(entitlement + ' | allowed="true"', windowed), aggregate(entitlement, windowed)), '权益校验通过率'),
  query(aggregate(entitlement + ' | allowed="false"', { ...windowed, group:['reason'] }), '拒绝 · {{reason}}'),
  query(aggregate(webhook, { ...windowed, group:['provider','outcome'] }), 'Webhook · {{provider}} · {{outcome}}'),
], { overrides:[labelOverride('权益校验通过率',['unit','percentunit'],['custom.axisPlacement','right'],['max',1])] })

panel('k1', '核心 API QPS 与 5xx 趋势', 'timeseries', '按五分钟窗口计算，排除探针。', [
  query(aggregate(core,{operation:'rate',window:'5m'}), '请求 QPS'),
  query(`${aggregate(serverErrors,{window:'5m'})} or vector(0)`, '5xx 错误数'),
], { unit:'reqps', overrides:[labelOverride('5xx 错误数',['unit','short'],['custom.axisPlacement','right'])] })
panel('k2', '关键路由延迟（P50 / P95）', 'bargauge', '按方法及归一化路由显示最慢的十组。', [
  ...[[0.5,'P50'],[0.95,'P95']].map(([q,label]) =>
    instant(`topk(10, ${percentile(withCategory(core, `{{ .method }} {{ .route }} · ${label}`), 'duration_ms', ['category'], q)})`)),
], { unit:'ms', transformations:categories })
const dependencyGroup = { group:['action'] }
const upstreamTotal = aggregate(upstream, dependencyGroup)
panel('k3', 'Auth 上游鉴权依赖健康矩阵', 'table', '按鉴权操作查看请求量、成功率、延迟及失败原因。', [
  instant(upstreamTotal, '请求量'),
  instant(ratio(aggregate(upstream + ' | outcome="success"', dependencyGroup), upstreamTotal, `0 * (${upstreamTotal})`), '成功率'),
  instant(percentile(upstream, 'duration_ms', ['action'], 0.95), 'P95'),
  instant(aggregate(upstream + ' | outcome="failed"', {group:['action','error_code']}), '失败数'),
], { transformations:metricColumns({ action:'鉴权操作', 'Value #A':'请求量','Value #B':'成功率','Value #C':'P95','Value #D':'失败数',error_code:'失败原因' }), overrides:[labelOverride('成功率',['unit','percentunit']),labelOverride('P95',['unit','ms'])] })
panel('k4', 'Top 10 4xx / 5xx 错误码', 'bargauge', '包括失败的探针。', [
  instant(`topk(10, ${aggregate(withCategory(http + ' | status=~"[45][0-9]{2}"', '{{ .status }} · {{ .error_code }}'), categoryGroup)})`),
], { transformations:categories })
const steps = ['expire','sync','purge']
const stepFields = steps.map((step) => `${step}_processed="${step}.processed"`)
const stepStats = maintenance.replace('duration_ms="duration_ms"', `duration_ms="duration_ms", ${stepFields.join(', ')}`)
const maintenanceCount = (step) => `sum(sum_over_time(\n${stepStats}\n| keep ${step}_processed | unwrap ${step}_processed | __error__="" [1h]))`
panel('k5', 'Cron 维护耗时、处理量与失败数', 'timeseries', '耗时红线为 8 秒。处理量和失败数取最近一小时。', [
  query(maintenanceMax('10m'), '维护耗时'),
  ...steps.map((step) => query(maintenanceCount(step), `${step} · 处理数`)),
  query(aggregate(maintenanceFailures,{window:'1h',group:['task']}), '{{task}} · 失败数'),
], { unit:'ms', thresholds:[green(),red(8000)], overrides:[
  labelOverride('维护耗时',['custom.thresholdsStyle',{mode:'line'}]),
  { matcher:{id:'byRegexp',options:'/数$/'}, properties:[{id:'unit',value:'short'},{id:'custom.axisPlacement',value:'right'}] },
] })
// Keep this query and its request ID visibility rule identical in the Auth dashboard.
const traceVisibility = { kind: 'ConditionalRenderingGroup', spec: {
  visibility: 'show', condition: 'and', items: [
    { kind: 'ConditionalRenderingVariable', spec: {
      variable: 'request_id', operator: 'matches',
      value: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$',
    } },
  ],
} }
const crossTrace = logs('auth[.]|billing[.]', ['request_id'], { billing: true, requestId: true })
panel('k6', 'X-Request-Id 跨 Billing ↔ Auth 串联日志排障', 'logs', '填入完整 X-Request-Id，以时间排序查看当前环境两项服务实际记录的事件。', [{ ...query(crossTrace), maxLines: 200 }])

function grid(items) {
  return { kind: 'GridLayout', spec: { items: items.map(([name,x,y,width,height]) => ({ kind: 'GridLayoutItem', spec: { x,y,width,height, element: { kind: 'ElementReference', name } } })) } }
}
function row(layout) { return { kind: 'RowsLayoutRow', spec: { hideHeader: true, collapse: false, layout } } }
function tab(title, items) { return { kind: 'TabsLayoutTab', spec: { title, layout: grid(items) } } }
function backendTab(items) {
  const traceRow = row(grid([['k6',0,0,24,11]]))
  traceRow.spec.conditionalRendering = traceVisibility
  return { kind: 'TabsLayoutTab', spec: { title: '后端指标', layout: {
    kind: 'RowsLayout', spec: { rows: [row(grid(items)), traceRow] },
  } } }
}
function custom(name, label, options, defaultValue) {
  const current = options.find(option => option.value === defaultValue)
  return { kind: 'CustomVariable', spec: { name, label, query: options.map(({text,value}) => text === value ? value : `${text} : ${value}`).join(','), options, current, multi:false, includeAll:false, allowCustomValue:false, hide:'dontHide', skipUrlSync:false } }
}
const option = (value,text = value) => ({ text,value })
const resource = {
  apiVersion: 'dashboard.grafana.app/v2', kind: 'Dashboard', metadata: { name: dashboardUid },
  spec: {
    title: 'Molis Billing 监控看板', description: 'Billing 业务及后端指标。环境单选，统一 schema 1。',
    tags: ['molis','billing','cloudflare','loki'],
    annotations: [], cursorSync: 'Off', editable: true, preload: false,
    elements: panels,
    layout: { kind: 'RowsLayout', spec: { rows: [
      row(grid([['kpi-availability',0,0,5,4],['kpi-errors',5,0,5,4],['kpi-payment',10,0,5,4],['kpi-auth',15,0,5,4],['kpi-maintenance',20,0,4,4]])),
      row({ kind:'TabsLayout', spec:{ tabs:[
        tab('业务指标', [['b1',0,0,14,9],['b2',14,0,10,9],['b3',0,9,14,10],['b4',14,9,10,10],['b5',0,19,24,9]]),
        backendTab([['k1',0,0,14,9],['k2',14,0,10,9],['k3',0,9,14,10],['k4',14,9,10,10],['k5',0,19,24,11]]),
      ] } }),
    ] } },
    links: [{ title:'Molis Auth 看板', type:'link', icon:'external link', tooltip:'打开 Auth 日志看板', url:'/d/molis-auth-observability-v2/molis-auth-observability-v2?${env:queryparam}', tags:[], asDropdown:false, targetBlank:true, includeVars:false, keepTime:true }],
    timeSettings: { from:'now-24h', to:'now', timezone:'browser', autoRefresh:'1m', autoRefreshIntervals:['1m','5m','15m','1h'], quickRanges:['1h','6h','24h','7d'].map(value=>({display:value,from:`now-${value}`,to:'now'})), hideTimepicker:false, weekStart:'monday' },
    variables: [
      { kind:'DatasourceVariable', spec:{ name:'datasource', label:'Loki 数据源', pluginId:'loki', regex:'', current:option(''), options:[], refresh:'onDashboardLoad', multi:false, includeAll:false, allowCustomValue:false, hide:'dontHide', skipUrlSync:false } },
      custom('env','环境',[option('prod','PROD 生产环境'),option('test','TEST 测试环境')],'prod'),
      { kind:'TextVariable', spec:{ name:'request_id', label:'X-Request-Id', current:option(''), query:'', hide:'dontHide', skipUrlSync:false } },
    ],
  },
}

const output = `${JSON.stringify(resource, null, 2)}\n`
if (process.argv.includes('--stdout')) process.stdout.write(output)
else writeFileSync(new URL('./grafana-billing-dashboard.json', import.meta.url), output)
