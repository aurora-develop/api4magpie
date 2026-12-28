import { randomBytes, createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import pkg from './package.json' with { type: 'json' }
import { atomicWrite, latestTag, newer } from './updates.mjs'

const services = new Map()
const root = join(homedir(), '.cache', 'api4magpie')
const modes = ['inherit', 'on', 'off']
let server

export function pageSettings(id, inherited, directory = root, vault = globalThis.Bun?.secrets) {
  const scope = createHash('sha256').update(directory).digest('hex').slice(0, 20)
  const credential = { service: 'api4magpie', name: scope + '-' + id }
  const preference = join(directory, id + '-updates.txt')
  const marker = join(directory, id + '-connection.txt')
  async function read(path) {
    try { return await readFile(path, 'utf8') } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return ''
    }
  }
  async function mode() { return await read(preference) || 'inherit' }
  async function account() {
    if (!await read(marker)) return
    const value = await vault?.get(credential)
    if (!value) throw new Error('请在 api4magpie 重新保存服务密钥或恢复本机托管')
    const { baseURL, key } = JSON.parse(value)
    return { type: 'api', key, metadata: { mode: 'external', baseURL } }
  }
  return {
    account, mode,
    async autoUpdate() {
      const policy = await mode()
      return policy === 'inherit' ? inherited() : policy === 'on'
    },
    async setMode(value) {
      if (!modes.includes(value)) throw new Error('更新设置无效')
      await atomicWrite(preference, value)
    },
    async save(baseURL, key) {
      if (!vault) throw new Error('系统凭据库不可用')
      await vault.set({ ...credential, value: JSON.stringify({ baseURL, key }) })
      await atomicWrite(marker, 'external')
    },
    async clear() {
      await vault?.delete(credential)
      await rm(marker, { force: true })
    },
  }
}
async function describe({ page, runtime }) {
  const [file, mode, enabled, connection] = await Promise.all([
    runtime.status(), page.mode(), page.autoUpdate(), page.account().catch(() => null),
  ])
  return { ...file, mode, enabled, baseURL: connection?.metadata.baseURL || '', unavailable: connection === null }
}

async function handle({ action, id, mode, baseURL, token }) {
  if (action === 'plugin') {
    const tag = await latestTag('api4magpie', AbortSignal.timeout(15000))
    return { tag, newer: newer(tag.slice(1), pkg.version) }
  }
  const service = services.get(id)
  if (!service) throw new Error('服务商尚未加载，请刷新页面')
  const { page, runtime, external, proxy } = service
  switch (action) {
    case 'status': break
    case 'policy': await page.setMode(mode); break
    case 'reset': await page.clear(); break
    case 'save': {
      const entry = external(baseURL, token)
      if (entry.type !== 'success') throw new Error(entry.error)
      const url = new URL(entry.metadata.baseURL)
      if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new Error('远程 API 地址请使用 HTTPS')
      }
      await page.save(entry.metadata.baseURL, entry.key)
      break
    }
    case 'update': await runtime.update(await proxy()); break
    default: throw new Error('操作无效')
  }
  return describe(service)
}

export function registerPage(id, service, settings) {
  services.set(id, service)
  if (server) return
  const port = Number(settings?.port || pkg.magpie.page.service.port)
  const host = '127.0.0.1:' + port
  const nonce = randomBytes(24).toString('hex')
  const headers = {
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; connect-src 'self' http://" + host + "; base-uri 'none'; form-action 'none'",
  }
  try {
    server = Bun.serve({
      hostname: '127.0.0.1', port, maxRequestBodySize: 16384, idleTimeout: 240,
      async fetch(req) {
        const path = new URL(req.url).pathname
        const origin = req.headers.get('origin')
        if (req.headers.get('host') !== host || (origin && origin !== 'null' && origin !== 'http://' + host)) return new Response(null, { status: 403 })
        if (req.method === 'GET' && path === '/') {
          const html = await readFile(new URL('./page/settings.html', import.meta.url), 'utf8')
          return new Response(html.replaceAll('__NONCE__', nonce).replaceAll('__VERSION__', pkg.version), {
            headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (req.method !== 'POST' || path !== '/api' || req.headers.get('content-type') !== 'text/plain') return new Response(null, { status: 404 })
        const data = await req.json().catch(() => null)
        if (data?.nonce !== nonce) return new Response(null, { status: 403 })
        const responseHeaders = { ...headers, 'access-control-allow-origin': 'null' }
        try {
          return Response.json(await handle(data), { headers: responseHeaders })
        } catch (error) {
          const message = ['save', 'reset'].includes(data.action) && !/^(请|远程)/.test(error.message)
            ? '系统凭据库操作失败，请检查权限和密钥长度' : error.message
          return Response.json({ error: message }, { status: 400, headers: responseHeaders })
        }
      },
    })
    server.unref()
  } catch (error) {
    console.warn('api4magpie 配置页启动失败', error.code)
  }
}
