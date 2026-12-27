import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import releases from './releases.json' with { type: 'json' }

const host = '127.0.0.1'
const sha256 = data => createHash('sha256').update(data).digest('hex')

function target(id, root) {
  const { repo, version, assets } = releases[id]
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  let platform = os + '-' + arch
  // These two releases ship only x64 builds on macOS and Windows.
  if (arch === 'arm64' && ['darwin', 'windows'].includes(os)) platform = os + '-amd64'
  const hashes = assets[platform]
  if (!hashes) throw new Error(id + ' 暂缺 ' + platform + ' 发布包，请连接已有 API')
  const folder = [id, version, platform].join('-')
  const name = id + (os === 'windows' ? '.exe' : '')
  return {
    hashes,
    url: 'https://github.com/aurora-develop/' + repo + '/releases/download/v' + version + '/' + folder + '.tar.gz',
    entry: folder + '/' + name,
    path: join(root, folder, name),
    dir: join(root, folder),
  }
}

async function verified(file) {
  try {
    return sha256(await readFile(file.path)) === file.hashes.binary
  } catch (error) {
    if (error.code === 'ENOENT') return false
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
  if (sha256(archive) !== file.hashes.archive) throw new Error('下载包 SHA-256 校验失败 · ' + file.url)

  // Each pinned tar has exactly a directory header, a file header, then the binary.
  // Read only that entry. Archive paths are never used as local paths.
  const tar = gunzipSync(archive, { maxOutputLength: 96 * 1024 * 1024 })
  const name = tar.toString('utf8', 512, 612).split('\0')[0]
  const length = Number.parseInt(tar.toString('ascii', 636, 648), 8)
  const binary = tar.subarray(1024, 1024 + length)
  if (name !== file.entry || tar[668] !== 48 || sha256(binary) !== file.hashes.binary) {
    throw new Error('可执行文件校验失败 · ' + file.entry)
  }
  signal?.throwIfAborted()
  await mkdir(file.dir, { recursive: true, mode: 0o700 })
  const temp = file.path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, binary, { flag: 'wx', mode: 0o700, signal })
    signal?.throwIfAborted()
    await rename(temp, file.path)
  } catch (error) {
    // A concurrent Magpie host may have installed and opened the same file on Windows.
    if (!(await verified(file))) throw error
  } finally {
    await rm(temp, { force: true })
  }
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
    FREE_ACCOUNTS: String(id === 'aurora'), FREE_ACCOUNTS_NUM: '1',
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
  let running
  let pending
  let download

  function ensureBinary(options) {
    download ??= install(target(id, root), options).finally(() => { download = undefined })
    return download
  }

  function stop() {
    const active = running
    running = undefined
    if (active) active.child.kill()
  }

  async function start({ signal, proxy } = {}) {
    signal?.throwIfAborted()
    const active = running
    if (active && active.proxy === proxy && await healthy(active.baseURL) && running === active) return active
    stop()
    const path = await ensureBinary({ signal })
    const cwd = join(root, 'work', id)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const port = await freePort()
    const baseURL = 'http://' + host + ':' + port + '/v1'
    const key = randomBytes(32).toString('hex')
    signal?.throwIfAborted()
    const child = spawn(path, [], {
      cwd, env: environment(id, port, key, proxy), windowsHide: true, stdio: 'ignore',
    })
    const instance = { child, baseURL, key, proxy }
    running = instance
    let failure
    const exited = error => {
      failure = error
      if (running === instance) running = undefined
      process.off('exit', cleanup)
    }
    const cleanup = () => child.kill()
    process.once('exit', cleanup)
    child.once('error', exited)
    child.once('exit', (code, reason) => exited(new Error(id + ' 已退出 · ' + (reason ?? code))))
    child.unref()
    try {
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        signal?.throwIfAborted()
        if (failure) throw failure
        if (await healthy(baseURL) && running === instance) return instance
        await delay(180, undefined, { signal })
      }
      throw new Error(id + ' 启动超时，请检查网络及 Magpie 代理设置')
    } catch (error) {
      stop()
      throw error
    }
  }

  return {
    cli: {
      name: id + ' v' + releases[id].version,
      installed: async () => verified(target(id, root)),
      install: ensureBinary,
    },
    async ready(options = {}) {
      // A cancelled model refresh must not cancel a chat waiting for the same startup.
      options.signal?.throwIfAborted()
      if (pending) {
        const instance = await pending.catch(() => undefined)
        options.signal?.throwIfAborted()
        if (instance && instance.proxy === options.proxy) return instance
      }
      pending ??= start(options).finally(() => { pending = undefined })
      return pending
    },
    stop,
  }
}
