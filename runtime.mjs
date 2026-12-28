import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import releases from './releases.json' with { type: 'json' }
import { atomicWrite, target, updateChannel } from './updates.mjs'

const host = '127.0.0.1'
const sha256 = data => createHash('sha256').update(data).digest('hex')

async function verified(file) {
  try {
    const receipt = JSON.parse(await readFile(file.path + '.json', 'utf8'))
    return receipt?.archive === file.archive && receipt.binary === sha256(await readFile(file.path))
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false
    throw error
  }
}

async function install(file, { signal, progress } = {}) {
  if (await verified(file)) return file.path
  const timeout = AbortSignal.timeout(120_000)
  const response = await fetch(file.url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('下载失败 HTTP ' + response.status + ' · ' + file.url)
  }
  const total = Number(response.headers.get('content-length'))
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 32 * 1024 * 1024) throw new Error('下载包超过 32 MiB')
    chunks.push(chunk)
    progress?.(size, total)
  }
  const archive = Buffer.concat(chunks)
  if (sha256(archive) !== file.archive) throw new Error('下载包 SHA-256 校验失败 · ' + file.url)

  // Only copy the expected regular file. Never use archive paths on disk.
  const tar = gunzipSync(archive, { maxOutputLength: 96 * 1024 * 1024 })
  let binary
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.toString('utf8', offset, offset + 100).split(String.fromCharCode(0))[0]
    const size = tar.toString('ascii', offset + 124, offset + 136).split(String.fromCharCode(0))[0].trim()
    if (!name || !/^[0-7]+$/.test(size)) break
    const length = Number.parseInt(size, 8)
    const start = offset + 512
    if (start + length > tar.length) break
    if (name === file.entry && length > 0 && [0, 48].includes(tar[offset + 156])) {
      binary = tar.subarray(start, start + length)
      break
    }
    offset = start + Math.ceil(length / 512) * 512
  }
  if (!binary) throw new Error('发布包缺少可执行文件 · ' + file.entry)
  const receipt = { archive: file.archive, binary: sha256(binary) }
  try {
    await atomicWrite(file.path, binary, 0o700, signal)
  } catch (error) {
    // Another host may already have opened the same executable on Windows.
    if (signal?.aborted || sha256(await readFile(file.path).catch(() => '')) !== receipt.binary) throw error
  }
  await atomicWrite(file.path + '.json', JSON.stringify(receipt), 0o600, signal)
  return file.path
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function environment(id, port, key, proxy) {
  const env = {
    SERVER_HOST: host, SERVER_PORT: String(port), Authorization: key,
    FREE_ACCOUNTS: String(id === 'gpt2api'), FREE_ACCOUNTS_NUM: '1',
  }
  for (const name of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  if (proxy) env.PROXY_URL = proxy
  return env
}

async function healthy(baseURL) {
  try {
    const res = await fetch(new URL('/ping', baseURL), { signal: AbortSignal.timeout(800), redirect: 'error' })
    return res.ok && (await res.json()).message === 'pong'
  } catch {
    return false
  }
}

export function createRuntime(id, root = join(homedir(), '.cache', 'api4magpie')) {
  const channel = updateChannel(id, root)
  const downloads = new Map()
  const instances = new Set()
  let running
  let pending
  let manual
  let updating
  let lifetime = new AbortController()

  function ensureBinary(file, options) {
    const key = file.archive
    if (!downloads.has(key)) {
      downloads.set(key, install(file, options).finally(() => downloads.delete(key)))
    }
    return downloads.get(key)
  }

  function stop() {
    lifetime.abort()
    lifetime = new AbortController()
    updating?.abort()
    running = undefined
    for (const instance of instances) instance.child.kill()
  }

  async function launch(file, proxy, signal) {
    signal.throwIfAborted()
    const path = await ensureBinary(file, { signal })
    const cwd = join(root, 'work', id, file.version)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const port = await freePort()
    const baseURL = 'http://' + host + ':' + port + '/v1'
    const key = randomBytes(32).toString('hex')
    signal?.throwIfAborted()
    const child = spawn(path, [], {
      cwd, env: environment(id, port, key, proxy), windowsHide: true, stdio: 'ignore',
    })
    const instance = { child, baseURL, key, proxy, file, requests: 0 }
    instances.add(instance)
    const cleanup = () => child.kill()
    const exited = error => {
      instance.failure = error
      instances.delete(instance)
      if (running === instance) running = undefined
      process.off('exit', cleanup)
    }
    process.once('exit', cleanup)
    child.once('error', exited)
    child.once('exit', (code, reason) => exited(new Error(id + ' 已退出 · ' + (reason ?? code))))
    child.unref()
    try {
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        signal.throwIfAborted()
        if (instance.failure) throw instance.failure
        if (await healthy(baseURL)) {
          signal.throwIfAborted()
          if (instance.failure) throw instance.failure
          return instance
        }
        await delay(180, undefined, { signal })
      }
      throw new Error(id + ' 启动超时，请检查网络及 Magpie 代理设置')
    } catch (error) {
      cleanup()
      throw error
    }
  }

  function activate(instance) {
    const old = running
    running = instance
    if (old && !old.requests) old.child.kill()
    return instance
  }

  async function start(proxy, signal) {
    const active = running
    if (active && active.proxy === proxy) {
      const ok = await healthy(active.baseURL)
      if (running && running.proxy === proxy && (running !== active || ok)) return running
    }
    updating?.abort()
    const file = await channel.read()
    try {
      return activate(await launch(file, proxy, signal))
    } catch (error) {
      const base = target(id, root)
      if (signal.aborted || file.version === base.version) throw error
      const restored = activate(await launch(base, proxy, signal))
      await channel.save(base).catch(() => {})
      return restored
    }
  }

  async function upgrade(active, signal, force = false) {
    const file = await channel.check(active.file, signal, force)
    if (!file || signal.aborted || running !== active) return
    const next = await launch(file, active.proxy, signal)
    try {
      if (signal.aborted || running !== active) return
      await channel.save(file, signal)
      if (!signal.aborted && !next.failure && running === active) activate(next)
    } finally {
      if (running !== next) next.child.kill()
    }
  }

  async function ready({ proxy, signal, autoUpdate = true } = {}) {
    const session = lifetime.signal
    if (!autoUpdate) updating?.abort()
    while (true) {
      session.throwIfAborted()
      signal?.throwIfAborted()
      if (pending) {
        await pending.catch(() => {})
        continue
      }
      const startup = signal ? AbortSignal.any([signal, session]) : session
      pending = start(proxy, startup).finally(() => { pending = undefined })
      const active = await pending
      signal?.throwIfAborted()
      if (active !== running) continue
      if (autoUpdate && !updating && !manual) {
        updating = new AbortController()
        upgrade(active, updating.signal).catch(error => {
          if (!updating.signal.aborted) console.warn(id + ' 自动更新失败，继续使用 v' + active.file.version + ' · ' + error.message)
        }).finally(() => { updating = undefined })
      }
      return active
    }
  }

  // Keep the old process alive until its final response is consumed or cancelled.
  async function request(options, send) {
    const active = await ready(options)
    active.requests++
    function release() {
      active.requests--
      if (active !== running && !active.requests) active.child.kill()
    }
    try {
      const response = await send(active)
      if (response instanceof Response && response.body) {
        const stream = new TransformStream()
        const result = new Response(stream.readable, response)
        response.body.pipeTo(stream.writable).then(release, release)
        return result
      }
      release()
      return response
    } catch (error) {
      release()
      throw error
    }
  }

  return {
    cli: {
      name: id + ' v' + releases[id].version,
      installed: async () => verified(await channel.read()),
      install: async options => ensureBinary(await channel.read(), options),
    },
    async status() {
      const file = await channel.read()
      return { version: file.version, installed: await verified(file), path: file.path, running: running?.file.version }
    },
    update(proxy) {
      manual ??= (async () => {
        const active = await ready({ proxy, autoUpdate: false })
        await upgrade(active, lifetime.signal, true)
        return running?.file.version
      })().finally(() => { manual = undefined })
      return manual
    },
    ready, request, stop,
  }
}
