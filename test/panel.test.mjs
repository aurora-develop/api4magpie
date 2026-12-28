import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pageSettings } from '../panel.mjs'

test('settings are per service and credential changes reach other hosts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'api4magpie-panel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const values = new Map()
  const vault = {
    get: ({ name }) => values.get(name),
    set: ({ name, value }) => values.set(name, value),
    delete: ({ name }) => values.delete(name),
  }
  const panel = pageSettings('gpt2api', () => true, dir, vault)
  const host = pageSettings('gpt2api', () => true, dir, vault)
  const duck = pageSettings('duck2api', () => true, dir, vault)
  await panel.setMode('off')
  assert.equal(await host.autoUpdate(), false)
  assert.equal(await duck.autoUpdate(), true)
  await panel.setMode('inherit')
  assert.equal(await host.autoUpdate(), true)
  await assert.rejects(panel.setMode('invalid'))
  await panel.save('https://example.test/v1', 'example1')
  assert.equal((await host.account()).key, 'example1')
  assert.equal(await duck.account(), undefined)
  assert.equal(await readFile(join(dir, 'gpt2api-connection.txt'), 'utf8'), 'external')
  await panel.save('https://example.test/v1', 'example2')
  assert.equal((await host.account()).key, 'example2')
  await panel.clear()
  assert.equal(await host.account(), undefined)
  assert.equal(values.size, 0)
})
