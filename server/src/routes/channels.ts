import { Hono } from 'hono'
import { z } from 'zod'
import { one, query } from '../db.js'
import { env } from '../env.js'
import { encryptSecret, maskSecret } from '../lib/crypto.js'
import { ApiError, badRequest, clientIp, notFound, parseJson } from '../lib/http.js'
import { defaultMessageOf, fillMessage } from '../lib/errorCodes.js'
import { requireAdmin, requireAuth } from '../middleware/auth.js'
import { recordAudit } from '../services/audit.js'
import { fireAndForgetLog } from '../services/logger.js'
import { extractUsage, SseUsageScanner } from '../services/proxy.js'
import {
  planUpstreamRequest,
  translateAnthropicJson,
  translateAnthropicStream,
  type ChannelLike
} from '../services/relay.js'
import { buildModelsUrl, parseModelsResponse, type ModelInfo } from '../services/models.js'
import {
  buildUpstreamHeaders,
  sessionEchoOf,
  parseJsonSafe,
  isVendorPreset,
  sanitizeExtraHeaders
} from '../services/proxy.js'
import { getSetting } from '../services/settings.js'
import { getUsageSnapshot, invalidateUsageCache } from '../services/usageFetch.js'
import {
  createAccount,
  getAccount,
  isRetriableStatus,
  listAccounts,
  mirrorChannelKey,
  primaryAccount,
  updateAccount,
  type AccountRow
} from '../services/accounts.js'
import { decryptKey, tryDecryptKey } from '../services/channels.js'
import { getProxyTarget } from '../services/proxies.js'
import { upstreamFetch } from '../services/proxyAgent.js'
import type { ProxyTarget } from '../services/proxyAgent.js'
import {
  toAccountDto,
  toChannelDto,
  type ChannelAccountRow,
  type ChannelRow
} from '../types.js'

export const channelRoutes = new Hono()

channelRoutes.use('*', requireAuth)

const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'invalid_id')

const httpUrl = z
  .string()
  .min(1, 'Base URL 不能为空')
  .refine((v) => /^https?:\/\//i.test(v), 'Base URL 必须以 http:// 或 https:// 开头')

/**
 * 拉取某渠道的模型列表并解析元信息（上下文长度等）。
 * 渠道级配置（路径 / 固定请求头 / 厂商兼容 / 超时）都会生效。
 */
async function fetchModelsFor(opts: {
  baseUrl: string
  upstreamKey: string
  modelsPath: string
  timeoutMs: number
  extraHeaders: Record<string, string>
  vendor: string
  /** 渠道默认协议决定认证头；mixed 按 openai 处理（模型列表接口本身是 OpenAI 风格） */
  protocol?: string
  /** 用于派生厂商会话头的稳定兜底值 */
  channelId?: string
  /** 走哪个代理；null/缺省 = 直连 */
  proxy?: ProxyTarget | null
}): Promise<{
  ok: boolean
  status: number
  latencyMs: number
  models: ModelInfo[]
  warnings: string[]
  message: string
  /** 上游 /models 的原始响应体（供用户复制排查，可能被截断） */
  raw: string
  rawTruncated: boolean
}> {
  const url = buildModelsUrl(opts.baseUrl, opts.modelsPath)
  const started = Date.now()

  try {
    const res = await upstreamFetch(url, {
      headers: buildUpstreamHeaders(opts.upstreamKey, 'application/json', {
        extraHeaders: opts.extraHeaders,
        vendor: opts.vendor,
        // 模型列表接口本身是 OpenAI 风格，只有纯 anthropic 渠道才换认证头；
        // mixed 渠道这里按 openai 处理
        protocol: opts.protocol === 'anthropic' ? 'anthropic' : 'openai',
        channelId: opts.channelId
      }).headers,
      signal: AbortSignal.timeout(Math.min(opts.timeoutMs, 20_000))
    })
    const latencyMs = Date.now() - started
    const text = await res.text()

    // 原始响应体一并返回：用户常需要拿它去核对上游到底给了什么
    const RAW_LIMIT = 512 * 1024
    const raw = text.length > RAW_LIMIT ? text.slice(0, RAW_LIMIT) : text
    const rawTruncated = text.length > RAW_LIMIT

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        models: [],
        warnings: [],
        message: `上游返回 ${res.status}：${text.slice(0, 200)}`,
        raw,
        rawTruncated
      }
    }

    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        models: [],
        warnings: [],
        message: '上游返回的不是合法 JSON',
        raw,
        rawTruncated
      }
    }

    const { models, warnings } = parseModelsResponse(parsed)
    return {
      ok: true,
      status: res.status,
      latencyMs,
      models,
      warnings,
      message: models.length > 0 ? `获取到 ${models.length} 个模型` : '上游没有返回任何模型',
      raw,
      rawTruncated
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      warnings: [],
      message: `连接失败：${err instanceof Error ? err.message : String(err)}`,
      raw: '',
      rawTruncated: false
    }
  }
}

const fetchModelsSchema = z.object({
  baseUrl: httpUrl,
  apiKey: z.string().default(''),
  modelsPath: z.string().max(200).default('/models'),
  timeoutMs: z.coerce.number().int().min(1000).max(600000).default(20000),
  extraHeaders: z.record(z.string(), z.string()).default({}),
  vendor: z.string().default('generic'),
  /** 决定用哪种认证头（anthropic 用 x-api-key） */
  protocol: z.enum(['openai', 'anthropic', 'mixed']).default('openai'),
  /** 选用哪个代理拉取模型列表；空 = 直连 */
  proxyId: z.string().optional()
})

/**
 * 新建渠道时先拉一次模型列表（此时渠道尚未保存，配置由前端临时提交）。
 * 仅管理员：会带着上游密钥发请求。
 */
channelRoutes.post('/fetch-models', requireAdmin, async (c) => {
  const body = await parseJson(c, fetchModelsSchema)
  validateChannelInput(body)
  const { headers } = sanitizeExtraHeaders(body.extraHeaders)

  const result = await fetchModelsFor({
    baseUrl: body.baseUrl,
    upstreamKey: body.apiKey,
    modelsPath: body.modelsPath,
    timeoutMs: body.timeoutMs,
    extraHeaders: headers,
    vendor: body.vendor,
    protocol: body.protocol,
    proxy: await getProxyTarget(body.proxyId)
  })
  return c.json(result)
})

/** 已保存的渠道：用库里存的密钥拉取 */
channelRoutes.post('/:id/fetch-models', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const ch = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!ch) throw notFound('channel_not_found')

  const primary = await primaryAccount(ch.id)
  const upstreamKey = decryptKey(primary?.key_cipher)

  const result = await fetchModelsFor({
    baseUrl: ch.base_url,
    upstreamKey,
    modelsPath: ch.models_path ?? '/models',
    timeoutMs: ch.timeout_ms,
    extraHeaders: ch.extra_headers ?? {},
    vendor: ch.vendor,
    protocol: ch.protocol,
    channelId: ch.id,
    proxy: await getProxyTarget(ch.proxy_id)
  })
  return c.json(result)
})

/**
 * 渠道字段的**形状**（不带默认值）。
 *
 * 关键：默认值不能写进 schema —— `createSchema.partial()` 会保留内层 `default()`，
 * 导致「只传部分字段」的 PATCH 把其余字段统统重置成默认值
 * （实测：PATCH {name} 会把 models 清空、protocol 重置为 openai）。
 * 因此这里只定义形状，默认值在**创建路径**上显式补（withCreateDefaults）。
 */
const channelShape = {
  name: z
    .string()
    .min(1, '名称不能为空')
    .max(64),
  baseUrl: httpUrl,
  /** openai / anthropic / mixed（混杂：逐模型决定协议） */
  protocol: z.enum(['openai', 'anthropic', 'mixed']),
  vendor: z.string(),
  extraHeaders: z.record(z.string(), z.string()),
  /** 模型列表 API 路径；默认 /models 即 OpenAI 协议约定 */
  modelsPath: z.string().max(200),
  /** 模型元信息（上下文长度等），键为模型 id */
  modelsMeta: z.record(z.string(), z.unknown()),
  /** 逐模型的协议 / Base URL 覆盖（混杂模式用） */
  modelOverrides: z.record(
    z.string(),
    z.object({
      protocol: z.enum(['openai', 'anthropic']).optional(),
      baseUrl: z.string().max(500).optional()
    })
  ),
  apiKey: z.string(),
  /** 选用的 HTTP 代理；null/空 = 直连 */
  proxyId: z.string().uuid().nullable().optional(),
  /** 余额/用量适配器 id；'' = 不提供余额 */
  usageAdapter: z.string().max(64),
  /** 余额接口 base 覆盖；'' = 用 adapter 默认 */
  usageUrl: z.string().max(500),
  /** 耗尽判定依据：balance（余额优先）| quota（用量限额优先）| plan（套餐优先） */
  limitPriority: z.enum(['balance', 'quota', 'plan']),
  /** 渠道并发上限：0 = 不限制（默认），>0 = 同时在途的上游请求上限 */
  maxConcurrency: z.coerce.number().int().min(0).max(100000),
  /** 只暴露映射模型：未映射的模型名不出现也不受理 */
  hideUnmappedModels: z.boolean(),
  models: z.array(z.string().min(1)),
  priority: z.coerce.number().int().min(1).max(9999),
  weight: z.coerce.number().int().min(1).max(1000),
  timeoutMs: z.coerce.number().int().min(1000).max(600000),
  status: z.enum(['active', 'disabled']),
  note: z.string().max(500)
}

/** 创建：name / baseUrl 必填，其余可选（默认值在 withCreateDefaults 里补） */
const createSchema = z
  .object(channelShape)
  .partial()
  .extend({ name: channelShape.name, baseUrl: channelShape.baseUrl })

/** 更新：全部可选，**任何未传字段都保持不变** */
const updateSchema = z
  .object(channelShape)
  .partial()
  .extend({ clearApiKey: z.boolean().optional() })

type CreateInput = z.infer<typeof createSchema>

/** 只在创建路径上补默认值 */
function withCreateDefaults(b: CreateInput) {
  return {
    name: b.name,
    baseUrl: b.baseUrl,
    protocol: b.protocol ?? 'openai',
    vendor: b.vendor ?? 'generic',
    extraHeaders: b.extraHeaders ?? {},
    modelsPath: b.modelsPath ?? '/models',
    modelsMeta: b.modelsMeta ?? {},
    modelOverrides: b.modelOverrides ?? {},
    // 代理：显式给了就用，没给则直连（与既有渠道行为一致）
    proxyId: b.proxyId ?? null,
    // 余额适配器：默认空 = 不提供余额（不改变既有行为）
    usageAdapter: b.usageAdapter ?? '',
    usageUrl: b.usageUrl ?? '',
    limitPriority: b.limitPriority ?? 'balance',
    hideUnmappedModels: b.hideUnmappedModels ?? false,
    maxConcurrency: b.maxConcurrency ?? 0,
    apiKey: b.apiKey ?? '',
    models: b.models ?? [],
    priority: b.priority ?? 100,
    weight: b.weight ?? 1,
    timeoutMs: b.timeoutMs ?? 120000,
    status: b.status ?? 'active',
    note: b.note ?? ''
  }
}

/** 校验厂商标识、固定请求头与逐模型覆盖；非法项直接 400，不静默丢弃 */
function validateChannelInput(input: {
  vendor?: string
  extraHeaders?: Record<string, string>
  modelOverrides?: Record<string, { protocol?: string; baseUrl?: string }>
}) {
  if (input.vendor !== undefined && !isVendorPreset(input.vendor)) {
    throw badRequest('unsupported_vendor_preset', undefined, { vendor: input.vendor })
  }
  if (input.extraHeaders !== undefined) {
    const { errors } = sanitizeExtraHeaders(input.extraHeaders)
    if (errors.length > 0) throw badRequest('invalid_extra_headers', { issues: errors })
  }
  if (input.modelOverrides !== undefined) {
    const issues: string[] = []
    for (const [model, ov] of Object.entries(input.modelOverrides)) {
      if (!model.trim()) issues.push('覆盖里的模型 id 不能为空')
      if (ov.baseUrl && !/^https?:\/\//i.test(ov.baseUrl)) {
        issues.push(`模型「${model}」的 Base URL 必须以 http:// 或 https:// 开头`)
      }
    }
    if (issues.length > 0) throw badRequest('invalid_model_override', { issues })
  }
}

/** 渠道的账户 DTO 列表（掩码已算好） */
async function accountDtos(channelId: string): Promise<ReturnType<typeof toAccountDto>[]> {
  const rows = await listAccounts(channelId)
  return rows.map((a) => toAccountDto(a, maskOfAccount(a)))
}

/** 批量版：一次查完所有渠道的账户，避免列表页 N+1 */
async function accountDtosByChannel(): Promise<Map<string, ReturnType<typeof toAccountDto>[]>> {
  const rows = await query<ChannelAccountRow>(
    `select * from channel_accounts order by priority asc, name asc, created_at asc`
  )
  const map = new Map<string, ReturnType<typeof toAccountDto>[]>()
  for (const a of rows) {
    const list = map.get(a.channel_id) ?? []
    list.push(toAccountDto(a, maskOfAccount(a)))
    map.set(a.channel_id, list)
  }
  return map
}

/** 面板上的密钥掩码；账户是密钥的载体，所以按账户算 */
function maskOfAccount(account: { key_cipher: string } | null): string {
  if (!account) return ''
  const key = tryDecryptKey(account.key_cipher)
  if (key === null) return '（密文无法解密，请重新填写）'
  return key ? maskSecret(key) : ''
}

channelRoutes.get('/', requireAdmin, async (c) => {
  const rows = await query<ChannelRow>(
    'select * from channels order by priority asc, name asc'
  )
  const byChannel = await accountDtosByChannel()
  return c.json({
    channels: rows.map((ch) => {
      const accounts = byChannel.get(ch.id) ?? []
      return toChannelDto(ch, accounts[0]?.apiKeyMasked ?? '', accounts)
    })
  })
})

/** 单个渠道详情（供渠道详情子页面使用；管理面，仅管理员） */
channelRoutes.get('/:id', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const ch = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!ch) throw notFound('channel_not_found')
  const accounts = await accountDtos(ch.id)
  return c.json({ channel: toChannelDto(ch, accounts[0]?.apiKeyMasked ?? '', accounts) })
})

channelRoutes.post('/', requireAdmin, async (c) => {
  const raw = await parseJson(c, createSchema)
  validateChannelInput(raw)
  const body = withCreateDefaults(raw)

  const exists = await one('select id from channels where name = $1', [body.name])
  if (exists) throw badRequest('channel_name_taken')

  const cipher = body.apiKey
    ? encryptSecret(body.apiKey, env.masterKey)
    : ''
  const { headers: extraHeaders } = sanitizeExtraHeaders(body.extraHeaders)

  const row = await one<ChannelRow>(
    `insert into channels
       (name, base_url, protocol, vendor, extra_headers, models_path, models_meta,
        model_overrides, api_key_cipher, proxy_id, models, priority, weight, timeout_ms,
        status, note, usage_adapter, usage_url, limit_priority, hide_unmapped_models,
        max_concurrency)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
     returning *`,
    [
      body.name,
      body.baseUrl,
      body.protocol,
      body.vendor,
      JSON.stringify(extraHeaders),
      body.modelsPath,
      JSON.stringify(body.modelsMeta),
      JSON.stringify(body.modelOverrides),
      cipher,
      body.proxyId ?? null,
      body.models,
      body.priority,
      body.weight,
      body.timeoutMs,
      body.status,
      body.note,
      body.usageAdapter ?? '',
      body.usageUrl ?? '',
      body.limitPriority ?? 'balance',
      body.hideUnmappedModels,
      body.maxConcurrency ?? 0
    ]
  )
  await recordAudit(c, 'channel.create', { type: 'channel', id: row!.id }, {
    name: row!.name,
    baseUrl: row!.base_url,
    protocol: row!.protocol,
    usageAdapter: row!.usage_adapter
  })

  // 账户才是密钥的载体：首个账户与渠道同时创建
  if (cipher) {
    await createAccount(row!.id, { name: '默认账户', keyCipher: cipher })
  }
  const accounts = await accountDtos(row!.id)

  return c.json({ channel: toChannelDto(row!, accounts[0]?.apiKeyMasked ?? '', accounts) }, 201)
})

channelRoutes.patch('/:id', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const body = await parseJson(c, updateSchema)
  validateChannelInput(body)

  const current = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!current) throw notFound('channel_not_found')

  if (body.name && body.name !== current.name) {
    const dup = await one('select id from channels where name = $1 and id <> $2', [
      body.name,
      id
    ])
    if (dup) throw badRequest('channel_name_taken')
  }

  let cipher = current.api_key_cipher
  if (body.clearApiKey) cipher = ''
  else if (body.apiKey) cipher = encryptSecret(body.apiKey, env.masterKey)

  const extraHeaders =
    body.extraHeaders === undefined
      ? current.extra_headers
      : sanitizeExtraHeaders(body.extraHeaders).headers

  const row = await one<ChannelRow>(
    `update channels set
       name           = coalesce($2, name),
       base_url       = coalesce($3, base_url),
       protocol       = coalesce($4, protocol),
       vendor         = coalesce($5, vendor),
       extra_headers  = $6,
       models_path    = coalesce($7, models_path),
       models_meta    = coalesce($8, models_meta),
       model_overrides = coalesce($9, model_overrides),
       api_key_cipher = $10,
       proxy_id       = $11,
       models         = coalesce($12, models),
       priority       = coalesce($13, priority),
       weight         = coalesce($14, weight),
       timeout_ms     = coalesce($15, timeout_ms),
       status         = coalesce($16, status),
       note           = coalesce($17, note),
       usage_adapter  = coalesce($18, usage_adapter),
       usage_url      = coalesce($19, usage_url),
       limit_priority = coalesce($20, limit_priority),
       hide_unmapped_models = coalesce($21, hide_unmapped_models),
       max_concurrency = coalesce($22, max_concurrency),
       updated_at     = now()
     where id = $1
     returning *`,
    [
      id,
      body.name ?? null,
      body.baseUrl ?? null,
      body.protocol ?? null,
      body.vendor ?? null,
      JSON.stringify(extraHeaders),
      body.modelsPath ?? null,
      body.modelsMeta === undefined ? null : JSON.stringify(body.modelsMeta),
      body.modelOverrides === undefined ? null : JSON.stringify(body.modelOverrides),
      cipher,
      // undefined = 不改动；null = 显式取消代理回到直连
      body.proxyId === undefined ? current.proxy_id : body.proxyId,
      body.models ?? null,
      body.priority ?? null,
      body.weight ?? null,
      body.timeoutMs ?? null,
      body.status ?? null,
      body.note ?? null,
      body.usageAdapter ?? null,
      body.usageUrl ?? null,
      body.limitPriority ?? null,
      body.hideUnmappedModels ?? null,
      body.maxConcurrency ?? null
    ]
  )
  // 只记「改了哪些字段」，不记值 —— 其中可能有密钥
  await recordAudit(c, 'channel.update', { type: 'channel', id }, {
    name: row!.name,
    changedFields: Object.keys(body)
  })

  // 适配器 / 地址 / 密钥变了，旧快照就是错的口径 —— 必须清掉
  if (
    body.usageAdapter !== undefined ||
    body.usageUrl !== undefined ||
    body.apiKey !== undefined ||
    body.clearApiKey ||
    body.baseUrl !== undefined
  ) {
    await invalidateUsageCache(id)
  }

  // 密钥变更同步到主账户（没有就建一条），再镜像回渠道列以支持回滚
  if (body.apiKey !== undefined || body.clearApiKey) {
    const primary = await primaryAccount(id)
    if (primary) await updateAccount(id, primary.id, { keyCipher: cipher })
    else if (cipher) await createAccount(id, { name: '默认账户', keyCipher: cipher })
    await mirrorChannelKey(id)
  }
  const accounts = await accountDtos(id)

  return c.json({ channel: toChannelDto(row!, accounts[0]?.apiKeyMasked ?? '', accounts) })
})

channelRoutes.delete('/:id', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const current = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!current) throw notFound('channel_not_found')
  await query('delete from channels where id = $1', [id])

  await recordAudit(c, 'channel.delete', { type: 'channel', id }, { name: current.name })
  await invalidateUsageCache(id)

  return c.json({ ok: true })
})

/**
 * 查看上游渠道的 API Key 明文：**仅管理员，且必然留审计**。
 * 与客户端 Key 的 reveal 同一套安全约束（见 DECISIONS D-013 / D-022）。
 */
channelRoutes.get('/:id/reveal', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const ch = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!ch) throw notFound('channel_not_found')

  const primary = await primaryAccount(ch.id)
  if (!primary?.key_cipher) {
    throw new ApiError(409, 'channel_key_empty', 'channel_no_secret')
  }

  const key = tryDecryptKey(primary.key_cipher)
  if (key === null) {
    throw new ApiError(
      500,
      'channel_key_decrypt_failed',
      'secret_decrypt_failed'
    )
  }

  // 审计写入失败会让整个请求失败（fail-closed），不留无声的痕迹
  await recordAudit(c, 'channel.reveal', { type: 'channel', id }, {
    name: ch.name,
    baseUrl: ch.base_url
  })

  return c.json({ key, name: ch.name, baseUrl: ch.base_url })
})

/**
 * 单个渠道的余额 / 用量快照（管理面，仅管理员）。
 * 走缓存；`?refresh=1` 强制刷新（管理员不受 key 的 usage_refresh 限制）。
 */
channelRoutes.get('/:id/usage', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const force = c.req.query('refresh') === '1'
  /*
   * reuseAccounts=1：复用 60s 内的逐账户结果。
   * 面板的刷新流程是「并行刷每个账户 → 再取聚合」，带上它就不会把每个账户再打一遍上游。
   */
  const reuseAccounts = c.req.query('reuseAccounts') === '1'
  const snapshot = await getUsageSnapshot(id, { force, reuseAccounts })
  return c.json(snapshot)
})

/** 连通性测试：拉取模型列表，并把最近一次结果（延迟/成败）落库供面板展示（管理面，仅管理员） */
channelRoutes.post('/:id/test', requireAdmin, async (c) => {
  const id = uuidSchema.parse(c.req.param('id'))
  const ch = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!ch) throw notFound('channel_not_found')

  const record = async (latencyMs: number, ok: boolean) => {
    await query(
      `update channels set last_latency_ms = $2, last_test_at = now(), last_test_ok = $3
        where id = $1`,
      [id, Math.max(0, Math.round(latencyMs)), ok]
    )
  }

  const primary = await primaryAccount(ch.id)
  const upstreamKey = tryDecryptKey(primary?.key_cipher)
  if (upstreamKey === null) {
      await record(0, false)
      return c.json({
        ok: false,
        status: 0,
        latencyMs: 0,
        models: [],
        message: '密钥无法解密，请重新填写'
      })
  }

  const result = await fetchModelsFor({
    baseUrl: ch.base_url,
    upstreamKey,
    modelsPath: ch.models_path ?? '/models',
    timeoutMs: ch.timeout_ms,
    extraHeaders: ch.extra_headers ?? {},
    vendor: ch.vendor,
    protocol: ch.protocol,
    channelId: ch.id,
    proxy: await getProxyTarget(ch.proxy_id)
  })

  await record(result.latencyMs, result.ok)

  return c.json({
    ok: result.ok,
    status: result.status,
    latencyMs: result.latencyMs,
    testedAt: new Date().toISOString(),
    // 兼容既有前端：仍给出 id 列表，同时附上元信息
    models: result.models.map((m) => m.id),
    modelInfo: result.models,
    message: result.ok ? '连通正常' : result.message
  })
})

/**
 * 直连上游的对话测试。
 *
 * 与 /v1 的区别（这正是它的用途）：
 *   - **绕过网关治理**：不走限流、配额、模型白名单、密钥计量
 *   - 直接用**该渠道自己的 Key 与固定请求头**打上游
 * 于是可以把「渠道本身通不通」与「网关整条链路通不通」分开判断。
 *
 * 仅管理员可用：它会消耗渠道的上游额度。诊断用途，不写 request_logs。
 */
channelRoutes.post('/:id/chat', requireAdmin, async (c) => {
  // 系统设置可关闭该诊断入口（它绕过网关的鉴权/限流/配额，直连上游）
  if (!(await getSetting('allowDirectChannelTest'))) {
    throw new ApiError(
      403,
      'direct_test_disabled',
      'direct_test_disabled'
    )
  }

  const id = uuidSchema.parse(c.req.param('id'))
  const found = await one<ChannelRow>('select * from channels where id = $1', [id])
  if (!found) throw notFound('channel_not_found')
  /*
   * 换个名字存一次：下面的 `attempt()` 是闭包，而在闭包里 TS 不会沿用
   * 「上面已判过空」这条收窄结论（`ch` 会被重新视作 null）。
   * 用非空常量捕获，比在每个引用点写 `ch!` 更能说明这层意图。
   */
  const ch: ChannelRow = found

  const raw = await c.req.text()
  const payload = parseJsonSafe(raw) as Record<string, unknown> | null
  if (!payload || typeof payload !== 'object') {
    throw badRequest('invalid_json_body')
  }

  const model = typeof payload.model === 'string' ? payload.model : ''

  /**
   * 要测哪些账户：面板可**多选**（`accountIds=a,b`），单个时兼容旧的 `accountId`。
   * 一个都不给就用主账户 —— 与引入多账户之前的行为保持一致。
   *
   * 给多个账户时按**给出顺序**依次尝试，只在「可重试的失败」上回退：
   * 一个号 401 不代表渠道不通，也不代表另一个号不行；
   * 而 400（参数 / 模型名错）是请求本身的问题，换号只会得到同一个答案。
   *
   * 显式点名要测的账户**不看冷却与额度标记** —— 这个入口的用途就是
   * 「我偏要知道这个号现在到底行不行」，替用户跳过等于没测。
   */
  const requested = [
    ...new Set(
      (c.req.query('accountIds') ?? c.req.query('accountId') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ]

  const accounts: AccountRow[] = []
  if (requested.length > 0) {
    for (const aid of requested) {
      const acc = await getAccount(ch.id, aid)
      if (!acc) throw notFound('account_not_found_named', { name: aid })
      accounts.push(acc)
    }
  } else {
    const primary = await primaryAccount(ch.id)
    if (primary) accounts.push(primary)
  }
  if (accounts.length === 0) throw badRequest('channel_no_accounts')

  /**
   * 直连测试同样要**按有效协议**发请求 —— 否则给 Anthropic 协议的模型发
   * OpenAI 格式、打到 /chat/completions，上游只会回一句「该走 /messages」。
   * 这里与网关路径共用同一个规划函数，两条路径不会再漂移。
   */
  const plan = planUpstreamRequest({
    channel: ch as unknown as ChannelLike,
    upstreamModel: model,
    restPath: '/chat/completions',
    payload,
    rawBody: raw,
    injectStreamUsage: true
  })

  if (plan.warnings.length > 0) {
    console.warn(
      `[portara] 直连测试翻译提示（${ch.name}）：${plan.warnings.join('；')}`
    )
  }

  const directProxy = await getProxyTarget(ch.proxy_id)
  /** 已经被跳过（且已记账）的账户，最终全失败时原样回给前端 */
  const skipped: string[] = []

  /**
   * 用一个账户打一次上游。
   *
   * 返回 `null` 表示「这个账户不行，但值得换个账户再试」——
   * 已失败的那次请求**照样记进 request_logs**，否则「为什么这次用到了备用号」
   * 在日志里查不到任何痕迹。
   */
  async function attempt(account: AccountRow): Promise<Response | null> {
    let upstreamKey: string
    try {
      upstreamKey = decryptKey(account.key_cipher)
    } catch {
      skipped.push(`${account.name}：密钥无法解密`)
      return null
    }

    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(ch.timeout_ms)])
    const startedAt = Date.now()

    const baseLog = {
      apiKeyId: null,
      apiKeyName: '',
      channelId: ch.id,
      channelName: ch.name,
      accountId: account.id,
      accountName: account.name,
      model,
      upstreamModel: model,
      path: '/chat/completions',
      clientIp: clientIp(c),
      source: 'playground'
    }

    const upstreamHeaders = buildUpstreamHeaders(upstreamKey, 'application/json', {
      extraHeaders: ch.extra_headers ?? {},
      vendor: ch.vendor,
      protocol: plan.protocol,
      channelId: ch.id,
      payload,
      contentEncoding: c.req.header('content-encoding')
    })
    const sessionEcho = sessionEchoOf(upstreamHeaders.session)

    /*
     * 账户名可以是中文，而 HTTP 头只能装 latin-1 —— 直接塞进去会在构造
     * Response 时抛错。编码成 ASCII 给前端，前端解回来。
     */
    const whoHeaders = {
      'x-portara-account': encodeURIComponent(account.name),
      'x-portara-account-id': account.id,
      'x-portara-skipped': String(skipped.length)
    }

    let res: Response
    try {
      res = await upstreamFetch(plan.url, {
        method: 'POST',
        headers: upstreamHeaders.headers,
        body: plan.bodyText,
        signal
      }, directProxy)
    } catch (err) {
      const message = signal.aborted
        ? `上游响应超时（${ch.timeout_ms}ms）`
        : `连接上游失败：${err instanceof Error ? err.message : String(err)}`

      fireAndForgetLog({
        ...baseLog,
        statusCode: 502,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: Date.now() - startedAt,
        ttftMs: null,
        error: message
      })

      // 客户端已经走了就别再换号重试 —— 没人接这次响应
      if (c.req.raw.signal.aborted) throw new ApiError(502, 'upstream_unreachable', message)
      skipped.push(`${account.name}：${message}`)
      return null
    }

    /*
     * 鉴权 / 额度 / 限流 / 5xx：换下一个账户。
     * 其余状态码（400 参数错、404 模型不存在等）原样返回 ——
     * 那是请求本身的问题，换号只会得到同一个答案，反而掩盖真实原因。
     */
    if (isRetriableStatus(res.status)) {
      const text = await res.text().catch(() => '')
      fireAndForgetLog({
        ...baseLog,
        statusCode: res.status,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: Date.now() - startedAt,
        ttftMs: null,
        error: text.slice(0, 300) || `上游返回 HTTP ${res.status}`
      })
      skipped.push(`${account.name}：HTTP ${res.status}`)
      return null
    }

    const contentType = res.headers.get('content-type') ?? 'application/json'
    const isStream = contentType.includes('text/event-stream')

    // ---- Anthropic 上游：响应要翻回 OpenAI 格式 ----
    if (plan.protocol === 'anthropic') {
      if (isStream && res.body) {
        const stream = translateAnthropicStream(
          res.body,
          model,
          (usage, ttftMs) => {
            fireAndForgetLog({
              ...baseLog,
              statusCode: res.status,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              totalTokens: usage.totalTokens,
              estimated: false,
              latencyMs: Date.now() - startedAt,
              ttftMs,
              error: ''
            })
          },
          startedAt
        )
        return new Response(stream, {
          status: res.status,
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
            'x-portara-direct': ch.name,
            'x-portara-protocol': 'anthropic',
            ...whoHeaders,
            ...sessionEcho
          }
        })
      }

      const text = await res.text()
      let body = text
      let tokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      if (res.ok) {
        try {
          const translated = translateAnthropicJson(text, model)
          body = translated.body
          tokens = translated.usage
        } catch {
          /* 解析失败就原样返回，错误由调用方看到 */
        }
      }

      fireAndForgetLog({
        ...baseLog,
        statusCode: res.status,
        ...tokens,
        estimated: false,
        latencyMs: Date.now() - startedAt,
        ttftMs: null,
        error: res.ok ? '' : text.slice(0, 300)
      })

      return new Response(body, {
        status: res.status,
        headers: {
          'content-type': res.ok ? 'application/json' : contentType,
          'x-portara-direct': ch.name,
          'x-portara-protocol': 'anthropic',
          ...whoHeaders,
          ...sessionEcho
        }
      })
    }

    // ---- OpenAI 上游：原样透传 ----
    if (isStream && res.body) {
      const [clientStream, scanStream] = res.body.tee()
      const scanner = new SseUsageScanner()
      let ttftMs: number | null = null

      void (async () => {
        const reader = scanStream.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (ttftMs === null) ttftMs = Date.now() - startedAt
            scanner.push(value)
          }
        } catch {
          /* 中断交由 finally 记账 */
        } finally {
          scanner.finish()
          const exact = scanner.usage
          const usage = exact ?? scanner.estimateFromBytes()
          fireAndForgetLog({
            ...baseLog,
            statusCode: res.status,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
            estimated: !exact,
            latencyMs: Date.now() - startedAt,
            ttftMs,
            error: exact ? '' : '上游未返回 usage，token 数为估算'
          })
        }
      })()

      return new Response(clientStream, {
        status: res.status,
        headers: {
          'content-type': contentType,
          'cache-control': 'no-cache',
          'x-accel-buffering': 'no',
          'x-portara-direct': ch.name,
          ...whoHeaders,
          ...sessionEcho
        }
      })
    }

    const text = await res.text()
    const usage = extractUsage(parseJsonSafe(text))

    fireAndForgetLog({
      ...baseLog,
      statusCode: res.status,
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      totalTokens: usage?.totalTokens ?? 0,
      estimated: false,
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      error: res.ok ? '' : text.slice(0, 300)
    })

    return new Response(text, {
      status: res.status,
      headers: {
        'content-type': contentType,
        'x-portara-direct': ch.name,
        ...whoHeaders,
        ...sessionEcho
      }
    })
  }

  for (const account of accounts) {
    const res = await attempt(account)
    if (res) return res
  }

  throw new ApiError(
    502,
    'all_selected_accounts_failed',
    fillMessage(defaultMessageOf('all_selected_accounts_failed'), { detail: skipped.join('；') }),
    undefined,
    { detail: skipped.join('；') }
  )
})
