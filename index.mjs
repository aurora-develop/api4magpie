import { createRuntime } from './runtime.mjs'
import { pageSettings, registerPage } from './panel.mjs'

function external(baseURL, token) {
  try {
    const key = typeof token === 'string' ? token.trim().replace(/^Bearer +/i, '') : ''
    if (!/^[!-~]+$/.test(key) || /^eyJ[\w-]+[.]/.test(key)) {
      return { type: 'failed', error: '请填写服务端配置的 Authorization 密钥，免密填 -' }
    }
    return { type: 'success', key, metadata: { mode: 'external', baseURL: apiBase(baseURL) } }
  } catch {
    return { type: 'failed', error: '请输入完整的 HTTP(S) 服务地址' }
  }
}

function imported(texts) {
  const results = []
  for (const [index, text] of texts.entries()) {
    try {
      const data = JSON.parse(text)
      for (const item of Array.isArray(data) ? data : [data]) {
        if (results.length >= 100) return [{ type: 'failed', error: '每批最多 100 项' }]
        results.push(external(item?.baseURL, item?.serviceToken))
      }
    } catch {
      results.push({ type: 'failed', error: '文件 ' + (index + 1) + ' 的 JSON 格式错误' })
    }
  }
  return results.length ? results : [{ type: 'failed', error: '请填写 baseURL 和 serviceToken' }]
}

const sdk = '@ai-sdk/openai-compatible'
const services = {
  duck2api: {
    name: 'Duck2API',
    upstream: 'https://duck.ai',
    defaults: ['gpt-5.4-mini', 'gpt-5.4-nano', 'claude-haiku-4-5', 'mistral-small', 'tinfoil/gpt-oss-120b'],
  },
  gpt2api: { name: 'GPT2api', upstream: 'https://chatgpt.com', defaults: ['auto'] },
}

function apiBase(value) {
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入 HTTP(S) 服务地址，密钥请填在 API Key 中')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1(?:\/(?:chat\/completions|models|responses))?$/, '')
  return url.origin + path + '/v1'
}

function modelRows(id, ids, media) {
  const isDuck = id === 'duck2api'
  const rows = Object.fromEntries(ids.map(model => {
    const reasoning = /^gpt-(5|6)|^o[134]/.test(model)
    return [model, {
      id: model, name: model, tool_call: !isDuck, reasoning,
      ...(isDuck && reasoning ? { variants: { none: {}, low: {} } } : {}),
      attachment: media,
      modalities: { input: media ? ['text', 'image'] : ['text'], output: ['text'] },
    }]
  }))
  if (media) {
    const image = isDuck ? 'duck-image' : 'gpt-image-2'
    rows[image] = {
      id: isDuck ? 'gpt-5.4-mini' : image, name: isDuck ? 'Duck.ai Image' : 'GPT Image 2',
      attachment: true, tool_call: false, modalities: { input: ['text', 'image'], output: ['image'] },
    }
    rows['tts-1'] = { name: 'TTS', tool_call: false, modalities: { input: ['text'], output: ['audio'] } }
    rows['whisper-1'] = { name: 'Transcription', tool_call: false, modalities: { input: ['audio'], output: [] } }
  }
  return rows
}

function methods(id, local) {
  return [
    {
      type: 'api', keyless: true, label: '自动下载并启动（本机）',
      async authorize(_, { signal } = {}) {
        try {
          await local(signal)
          return { type: 'success', key: 'managed-' + id, metadata: { mode: 'managed' } }
        } catch (error) {
          return { type: 'failed', error: services[id].name + ' 启动失败 · ' + error.message }
        }
      },
    },
    {
      type: 'api', label: '连接已有 API · 添加服务 Access Token',
      prompts: [
        {
          type: 'text', key: 'baseURL', message: 'API 地址', placeholder: 'http://127.0.0.1:8080/v1',
          validate(value) {
            try { apiBase(value) } catch { return '请输入完整的 HTTP(S) 服务地址' }
          },
        },
        { type: 'password', key: 'apiKey', message: services[id].name + ' 服务 Access Token（Authorization，免密填 -）' },
      ],
      async authorize({ baseURL, apiKey } = {}) {
        return external(baseURL, apiKey)
      },
    },
  ]
}

function upstreamHeaders(key, source) {
  const incoming = new Headers(source)
  const headers = new Headers()
  for (const name of ['content-type', 'accept', 'anthropic-version', 'anthropic-beta']) {
    if (incoming.has(name)) headers.set(name, incoming.get(name))
  }
  if (key && key !== '-') headers.set('authorization', 'Bearer ' + key)
  return headers
}

async function forward(id, endpoint, input, init, webSearch) {
  const request = input instanceof Request ? input : undefined
  const { pathname, search } = new URL(request?.url ?? input)
  const route = pathname.replace(/^\/v1\//, '/')
  if (!/^\/(chat\/completions|responses|messages|models|images\/(generations|edits|variations)|audio\/(speech|transcriptions|translations)|files(?:\/[\w-]+(?:\/content)?)?)$/.test(route)) {
    throw new Error('未知 API 路径 ' + pathname)
  }
  const method = init.method ?? request?.method ?? 'POST'
  const headers = upstreamHeaders(endpoint.key, init.headers ?? request?.headers)
  let body = init.body
  if (body === undefined && request?.body) body = await request.arrayBuffer()
  if (id === 'duck2api' && body && (route === '/chat/completions' && webSearch || route.startsWith('/images/'))) {
    const payload = new Response(body, { headers: { 'content-type': headers.get('content-type') ?? 'application/json' } })
    if (headers.get('content-type')?.startsWith('multipart/form-data')) {
      const form = await payload.formData()
      if (form.get('model') === 'duck-image') form.set('model', 'gpt-5.4-mini')
      headers.delete('content-type')
      body = form
    } else {
      const data = await payload.json()
      if (route === '/chat/completions') data.web_search ??= true
      if (data.model === 'duck-image') data.model = 'gpt-5.4-mini'
      body = JSON.stringify(data)
    }
  }
  return fetch(endpoint.baseURL + route + search, {
    method, headers, body, signal: init.signal ?? request?.signal, redirect: 'error',
  })
}

function plugin(id, input, settings) {
  const service = services[id]
  const runtime = createRuntime(id)
  // Magpie builds the SDK URL before invoking fetch. Only fetch resolves the current port.
  const api = 'https://' + id + '.invalid/v1'
  const proxy = () => input.magpie?.proxy?.(service.upstream)
  const page = pageSettings(id, () => input.magpie?.option?.(id, 'autoUpdate') ?? true)
  if (globalThis.Bun && input.magpie) registerPage(id, { runtime, proxy, page, external }, settings)
  const options = async signal => ({ signal, proxy: await proxy(), autoUpdate: await page.autoUpdate() })
  const local = async signal => runtime.ready(await options(signal))
  async function resolveAccount(auth) {
    if (auth?.metadata?.mode !== 'managed') return auth
    return await page.account() ?? auth
  }
  async function connect(auth, signal, send) {
    if (auth?.type !== 'api' || !auth.key) throw new Error('请先在 Magpie 中连接 ' + service.name)
    if (auth.metadata?.mode === 'managed') return runtime.request(await options(signal), send)
    return send({ baseURL: apiBase(auth.metadata?.baseURL), key: auth.key })
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[id] ??= {
        name: service.name, npm: sdk, api,
        models: modelRows(id, service.defaults, id === 'duck2api'),
      }
    },
    auth: {
      provider: id,
      importFrom: '粘贴 JSON 或选择文件，每项填写 baseURL 和 serviceToken（服务端 Authorization 密钥）。',
      import: imported,
      cli: runtime.cli,
      methods: methods(id, local),
      same(a, b) { return a.key === b.key && a.metadata?.baseURL === b.metadata?.baseURL },
      options: [
        { key: 'autoUpdate', label: '自动更新 ' + service.name, default: true, placement: 'top',
          description: '在 api4magpie 页面选择「跟随服务商」时生效，使用中每 6 小时检查一次。' },
        ...(id === 'duck2api' ? [{ key: 'webSearch', label: '默认启用 Duck.ai 联网搜索', default: false }] : []),
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== 'api') return {}
        return {
          baseURL: api, apiKey: 'api4magpie',
          async fetch(url, init = {}) {
            const search = id === 'duck2api' && input.magpie?.option?.(id, 'webSearch')
            return connect(await resolveAccount(await getAuth()), init.signal ?? url?.signal, endpoint => forward(id, endpoint, url, init, search))
          },
        }
      },
    },
    provider: {
      id,
      async models(provider, { auth, signal, local: offline } = {}) {
        if (auth?.type !== 'api' || offline) return provider.models
        auth = await resolveAccount(auth)
        const guest = id === 'gpt2api' && auth.metadata?.mode === 'managed'
        if (guest) {
          await local(signal)
          return provider.models
        }
        const timeout = AbortSignal.timeout(12_000)
        const res = await connect(auth, signal, endpoint => fetch(endpoint.baseURL + '/models', {
          headers: upstreamHeaders(endpoint.key), redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        }))
        if (!res.ok) {
          await res.body?.cancel()
          throw new Error(service.name + ' 模型列表请求失败 · HTTP ' + res.status)
        }
        const data = (await res.json()).data
        const ids = Array.isArray(data) ? data.map(row => row?.id).filter(value => typeof value === 'string' && value.trim()) : []
        if (!ids.length) throw new Error(service.name + ' 返回了空模型列表')
        if (id === 'gpt2api') ids.unshift('auto')
        const rows = modelRows(id, ids, true)
        return Object.fromEntries(Object.entries(rows).map(([model, row]) => [model, {
          ...row, id: model, api: { id: row.id ?? model, url: api, npm: sdk },
        }]))
      },
    },
  }
}

export const Duck2APIPlugin = async (input = {}, settings) => plugin('duck2api', input, settings)
export const GPT2APIPlugin = async (input = {}, settings) => plugin('gpt2api', input, settings)
