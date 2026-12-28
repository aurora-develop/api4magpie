import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenAIApiPlugin, AuroraPlugin, Duck2APIPlugin } from '../index.mjs'

const first = 'sk-proj-' + 'a'.repeat(32)
const second = 'sk-' + 'b'.repeat(32)

test('password field saves only the key, loader uses the selected account', async () => {
  const { auth, config } = await OpenAIApiPlugin()
  const cfg = {}
  await config(cfg)
  assert.equal(cfg.provider[auth.provider].api, 'https://api.openai.com/v1')
  const [method] = auth.methods
  const [prompt] = method.prompts
  assert.equal(prompt.type, 'password')
  const saved = await method.authorize({ [prompt.key]: ' ' + first + ' ' })
  assert.deepEqual(saved, { type: 'success', key: first })
  assert.equal((await method.authorize({ apiKey: 'invalid' })).type, 'failed')
  assert.deepEqual(await auth.loader(async () => ({ type: 'api', key: second })), {
    apiKey: second, baseURL: 'https://api.openai.com/v1',
  })
  for (const init of [AuroraPlugin, Duck2APIPlugin]) {
    assert.equal((await init()).auth.import, undefined)
  }
})

test('TXT and JSON imports deduplicate and redact errors', async () => {
  const { auth } = await OpenAIApiPlugin()
  const items = await auth.import([
    ['# comment', first, '', 'invalid'].join('\r\n'),
    JSON.stringify([{ api_key: first }, { apiKey: second }]),
    '{' + second,
  ])
  assert.deepEqual(items.filter(item => item.key).map(item => item.key), [first, second])
  const errors = items.filter(item => item.type === 'failed')
  assert.equal(errors.length, 2)
  assert.equal(JSON.stringify(errors).includes(second), false)
  const oversized = Array.from({ length: 101 }, (_, i) => first + i)
  assert.equal((await auth.import([JSON.stringify(oversized)]))[0].type, 'failed')
})

test('model discovery uses the selected key and reports HTTP errors', async t => {
  const { provider } = await OpenAIApiPlugin()
  const options = { auth: { type: 'api', key: first } }
  let status = 200
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/models')
    assert.equal(init.headers.authorization, 'Bearer ' + first)
    assert.equal(init.redirect, 'error')
    return Response.json({ data: [{ id: 'gpt-5.4-mini' }, { id: 'gpt-4o-audio-preview' }, { id: 'embedding' }] }, { status })
  })
  assert.deepEqual(Object.keys(await provider.models({}, options)), ['gpt-5.4-mini'])
  status = 401
  await assert.rejects(provider.models({}, options), { signIn: 'expired' })
})
