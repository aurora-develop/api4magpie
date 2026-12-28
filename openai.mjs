const id = 'openai-api'
const baseURL = 'https://api.openai.com/v1'
const sdk = '@ai-sdk/openai'
const invalid = '请输入以 sk- 开头的 OpenAI API Key'

function readKey(value) {
  const key = typeof value === 'string' ? value.trim() : ''
  return /^sk-[A-Za-z0-9_-]{20,}$/.test(key) && !key.startsWith('sk-admin-') ? key : ''
}

function parseFile(text) {
  const source = text.trim()
  if (!source.startsWith('[') && !source.startsWith('{')) {
    return source.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  }
  const json = JSON.parse(source)
  const items = Array.isArray(json) ? json : json.keys ?? json.accounts ?? [json]
  if (!Array.isArray(items)) throw new Error('JSON 列表格式错误')
  return items.map(item => typeof item === 'string' ? item : item?.api_key ?? item?.apiKey ?? item?.key)
}

function importKeys(texts, { signal } = {}) {
  const results = []
  const seen = new Set()
  for (const [index, text] of texts.entries()) {
    signal?.throwIfAborted()
    let values
    try {
      values = parseFile(text)
    } catch {
      results.push({ type: 'failed', error: '文件 ' + (index + 1) + ' 的 JSON 格式错误' })
      continue
    }
    for (const [i, value] of values.entries()) {
      const key = readKey(value)
      if (!key) {
        results.push({ type: 'failed', error: '文件 ' + (index + 1) + ' 第 ' + (i + 1) + ' 项格式错误' })
      } else if (!seen.has(key)) {
        seen.add(key)
        results.push({ type: 'success', key })
      }
    }
  }
  if (results.length > 100) return [{ type: 'failed', error: '请分批导入，每批最多 100 项' }]
  return results.length ? results : [{ type: 'failed', error: '文件为空，请每行填写一个 API Key' }]
}

async function models(provider, { auth, signal, local } = {}) {
  if (local || auth?.type !== 'api' || !auth.key) return provider.models
  const timeout = AbortSignal.timeout(15000)
  const res = await fetch(baseURL + '/models', {
    headers: { authorization: 'Bearer ' + auth.key }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok) {
    await res.body?.cancel()
    const error = new Error('OpenAI 模型列表请求失败 · HTTP ' + res.status)
    if (res.status === 401) error.signIn = 'expired'
    throw error
  }
  const { data } = await res.json()
  if (!Array.isArray(data)) throw new Error('OpenAI 模型列表格式错误')
  const rows = {}
  for (const item of data) {
    const model = item?.id
    if (typeof model !== 'string' || !/^(gpt-[4-9]|o[134](?:-|$))/.test(model)) continue
    if (/(audio|realtime|tts|transcribe|search-preview)/.test(model)) continue
    rows[model] = {
      id: model, name: model, api: { id: model, url: baseURL, npm: sdk },
      reasoning: /^(gpt-[5-9]|o)/.test(model),
    }
  }
  return rows
}

export async function OpenAIApiPlugin() {
  return {
    async config(config) {
      config.provider ??= {}
      config.provider[id] ??= { name: 'OpenAI API · GPT', api: baseURL, npm: sdk, models: {} }
    },
    auth: {
      provider: id,
      keysUrl: 'https://platform.openai.com/api-keys',
      methods: [{
        type: 'api', label: '添加 OpenAI API Key',
        prompts: [{
          type: 'password', key: 'apiKey', message: 'OpenAI API Key（发送至 api.openai.com）',
          placeholder: 'sk-proj-…', validate: value => readKey(value) ? undefined : invalid,
        }],
        async authorize({ apiKey } = {}) {
          const key = readKey(apiKey)
          return key ? { type: 'success', key } : { type: 'failed', error: invalid }
        },
      }],
      importFrom: '粘贴 OpenAI API Key 或选择 TXT / JSON 文件。每行一个 sk- 密钥，每批最多 100 项。保存后从 api.openai.com 获取模型。',
      import: importKeys,
      same: (a, b) => a.key === b.key,
      async loader(getAuth) {
        const auth = await getAuth()
        return auth?.type === 'api' && auth.key ? { baseURL, apiKey: auth.key } : {}
      },
    },
    provider: { id, models },
  }
}
