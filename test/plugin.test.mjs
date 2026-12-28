import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugins from '../index.mjs'
import { createRuntime } from '../runtime.mjs'
import { target, updateChannel } from '../updates.mjs'

test('two providers expose the same service credentials through import and password UI', async t => {
  const config = {}
  for (const factory of Object.values(plugins)) {
    const { auth, config: configure } = await factory()
    await configure(config)
    assert.equal(auth.methods[1].prompts[1].type, 'password')
    assert.equal(auth.options.find(o => o.key === 'autoUpdate').default, true)
    const baseURL = 'https://example.test/api'
    const account = await auth.methods[1].authorize({ baseURL, apiKey: 'demo' })
    assert.deepEqual(auth.import([JSON.stringify({ baseURL, serviceToken: 'demo' })]), [account])
    assert.equal(auth.import(['{}'])[0].type, 'failed')
    assert.equal(auth.import(['invalid'])[0].type, 'failed')
    const sdk = await auth.loader(() => ({ ...account, type: 'api' }))
    const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, baseURL + '/v1/chat/completions')
      assert.equal(init.headers.get('authorization'), 'Bearer demo')
      assert.equal(init.redirect, 'error')
      return new Response('ok')
    })
    assert.equal(await (await sdk.fetch(sdk.baseURL + '/chat/completions')).text(), 'ok')
    mock.mock.restore()
  }
  assert.deepEqual(Object.keys(config.provider).sort(), ['duck2api', 'gpt2api'])
})

test('bad download fails before install and leaves the selected release intact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'api4magpie-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const channel = updateChannel('gpt2api', root)
  const base = target('gpt2api', root)
  await channel.save(base)
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('bad archive'))
  assert.equal(await updateChannel('gpt2api', root).check(base, new AbortController().signal), undefined)
  assert.equal(mock.mock.callCount(), 0)
  const runtime = createRuntime('gpt2api', root)
  await assert.rejects(runtime.cli.install(), /SHA-256/)
  assert.equal(await runtime.cli.installed(), false)
  assert.deepEqual(await channel.read(), base)
})
