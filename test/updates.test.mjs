import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidate, newer, platform, target } from '../updates.mjs'

const assets = (prefix, version, system, hash = 'a'.repeat(64)) => [{
  name: prefix + '-' + version + '-' + system + '.tar.gz', digest: 'sha256:' + hash,
}]

test('versions sort semantically and unstable tags are skipped', () => {
  assert.equal(newer('2.10.0', '2.9.9'), true)
  assert.equal(newer('2.9.9', '2.10.0'), false)
  assert.equal(newer('2.10.0-rc.1', '2.9.9'), false)
})

test('candidate requires a newer stable release and its platform asset', () => {
  const release = { tag_name: 'v2.2.0', assets: assets('duck2api', '2.2.0', 'windows-amd64') }
  assert.deepEqual(candidate('duck2api', '2.1.9', release, 'windows-amd64'), { version: '2.2.0', archive: 'a'.repeat(64) })
  assert.equal(candidate('duck2api', '2.1.9', { ...release, prerelease: true }, 'windows-amd64'), undefined)
  assert.equal(candidate('duck2api', '2.1.9', { ...release, assets: [] }, 'windows-amd64'), undefined)
  assert.equal(candidate('gpt2api', '2.8.0', { ...release, tag_name: 'v2.9.0', assets: assets('duck2api', '2.9.0', 'windows-amd64') }, 'windows-amd64'), undefined)
})

test('Windows targets preserve the upstream executable case', () => {
  assert.match(target('gpt2api', 'C:/cache', undefined, 'windows-amd64').path, /GPT2api\.exe$/)
  assert.match(target('gpt2api', 'C:/cache', undefined, 'windows-amd64').url, /GPT2api-2\.8\.0-windows-amd64\.tar\.gz$/)
  assert.equal(platform('win32', 'arm64'), 'windows-amd64')
  assert.throws(() => target('gpt2api', 'C:/cache', { version: '2.9.0', archive: 'bad' }), /缺少可验证/)
})
