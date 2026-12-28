import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import releases from './releases.json' with { type: 'json' }

const interval = 6 * 60 * 60 * 1000
const stable = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/
const digest = /^[a-f0-9]{64}$/

export function newer(version, current) {
  if (!stable.test(version)) return false
  const a = version.split('.').map(Number)
  const b = current.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

export function platform(os = process.platform, arch = process.arch) {
  if (os === 'win32') os = 'windows'
  if (arch === 'x64' || (os === 'windows' && arch === 'arm64')) arch = 'amd64'
  if (arch === 'arm' && process.config.variables.arm_version === '7') arch = 'armv7'
  return os + '-' + arch
}

export function target(id, root, release, system = platform()) {
  const { repo, prefix, version: base, assets } = releases[id]
  const version = release?.version ?? base
  const archive = version === base ? assets[system] : release?.archive
  if (!assets[system] || !digest.test(archive) || (version !== base && !newer(version, base))) {
    throw new Error(id + ' 缺少可验证的 ' + system + ' 发布包')
  }
  const folder = [prefix, version, system].join('-')
  const name = prefix + (system.startsWith('windows-') ? '.exe' : '')
  const dir = join(root, folder)
  return {
    version, archive, dir, path: join(dir, name), entry: folder + '/' + name,
    url: 'https://github.com/aurora-develop/' + repo + '/releases/download/v' + version + '/' + folder + '.tar.gz',
  }
}

export function candidate(id, current, release, system = platform()) {
  const { prefix } = releases[id]
  if (release.draft || release.prerelease || !release.tag_name?.startsWith('v')) return
  const version = release.tag_name.slice(1)
  if (!newer(version, current)) return
  const name = [prefix, version, system].join('-') + '.tar.gz'
  const asset = release.assets?.find(item => item.name === name)
  if (!asset?.digest?.startsWith('sha256:')) return
  const archive = asset.digest.slice(7)
  if (digest.test(archive)) return { version, archive }
}

export async function atomicWrite(path, data, mode = 0o600, signal) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, data, { flag: 'wx', mode, signal })
    signal?.throwIfAborted()
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

export function updateChannel(id, root) {
  const path = join(root, id + '-' + platform() + '.json')
  let next = 0
  async function read() {
    try {
      const state = JSON.parse(await readFile(path, 'utf8'))
      const file = target(id, root, state)
      if (Number.isFinite(state.checked) && state.checked <= Date.now()) next = Math.max(next, state.checked + interval)
      return file
    } catch {
      return target(id, root)
    }
  }
  async function save({ version, archive }, signal) {
    const checked = Date.now()
    await atomicWrite(path, JSON.stringify({ version, archive, checked }), 0o600, signal)
    next = checked + interval
  }
  async function check(current, signal) {
    if (Date.now() < next) return
    const cached = await read()
    if (newer(cached.version, current.version)) return cached
    if (Date.now() < next) return
    next = Date.now() + 15 * 60 * 1000
    const url = 'https://api.github.com/repos/aurora-develop/' + releases[id].repo + '/releases/latest'
    const response = await fetch(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'api4magpie' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]), redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('GitHub HTTP ' + response.status)
    }
    const release = candidate(id, current.version, await response.json())
    if (release) return target(id, root, release)
    await save(current, signal)
  }
  return { read, save, check }
}
