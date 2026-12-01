// The Egress check behind Network Guard, shared by sideby and the network-guard plugin. A leaf module: hooks run it on
// every prompt and tool call, so it imports only Node built-ins and ./proxy, never the page or diagnosis code.
// It asks the vendor's own `/cdn-cgi/trace` through the Host's proxy settings, keeps the country and a hash of the
// address, and decides. Unlike the root entry point it sends requests and writes files, and only runs when the
// caller has turned the check on.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as tlsConnect } from 'node:tls'
import { proxyFor } from './proxy.ts'

export { proxyFor, redactedProxy, routeLabel } from './proxy.ts'

/**
 * Writes via a temp file in the same directory, fsyncs, then renames over `path`.
 * Refuses to write when `path` is a symlink so a write can never pass through a link into another directory.
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
  /** Checked after the temp file is complete, right before the rename; false aborts and keeps `path`. */
  beforeRename?: () => Promise<boolean>,
): Promise<boolean> {
  const existing = await lstat(path).catch(() => null)
  if (existing?.isSymbolicLink()) throw new Error(`refusing to write through a symlink: ${path}`)
  const tmp = join(dirname(path), `.${basename(path)}.network-guard-${randomBytes(6).toString('hex')}.tmp`)
  const fh = await open(tmp, 'wx', mode)
  try {
    await fh.writeFile(data)
    // Set the final mode before the rename (open's mode is reduced by the umask), so nothing can fail
    // after the target has been replaced.
    await fh.chmod(mode)
    await fh.sync()
  } catch (err) {
    await fh.close()
    await rm(tmp, { force: true })
    throw err
  }
  await fh.close()
  try {
    if (beforeRename && !(await beforeRename())) {
      await rm(tmp, { force: true })
      return false
    }
    await rename(tmp, path)
    return true
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}

/** Variables a launched Host reads for its proxy; the check uses the same ones, so it takes the same route. */
export const PROXY_VARS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const

/**
 * Set in a session's environment by whoever already decided about its Egress: sideby sets `sideby:<pid>` (its own pid,
 * the Host's parent) at every Launch, checked or not. Children inherit it, so another guard trusts it only through
 * `decidedBySideby`, which ties it to the Host process sideby started.
 */
export const DECIDED_BY_ENV = 'NETWORK_GUARD_DECIDED_BY'

/** The value sideby puts in `DECIDED_BY_ENV`: `sideby:<pid>` of the sideby process the Host runs as a child of. */
export const decidedByMark = (pid: number): string => `sideby:${pid}`

/** Runs `ps` with these arguments and resolves to its output; `decidedBySideby` takes another for tests. */
export type ProcessLister = (args: readonly string[], timeoutMs: number) => Promise<string>

const listProcesses: ProcessLister = (args, timeoutMs) =>
  new Promise((resolve, reject) =>
    execFile('ps', [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, out) =>
      err ? reject(err) : resolve(out),
    ),
  )

/** Executables that are a Host, or the script a Node or Bun Host runs. */
const HOST_NAMES = /^(claude|codex)(\.[cm]?js)?$/
const HOST_PACKAGES = [
  ['/@anthropic-ai/claude-code/', 'claude'],
  ['/@openai/codex/', 'codex'],
] as const
const baseName = (s: string) => s.slice(s.lastIndexOf('/') + 1)

/** The Host family a process is, or undefined. */
function hostFamily(comm: string, args: string | undefined): string | undefined {
  const name = baseName(comm.trim())
  const native = HOST_NAMES.exec(name)
  if (native) return native[1]
  if ((name !== 'node' && name !== 'bun') || !args) return undefined
  // The script is the first argument after the interpreter that is not an option.
  const script = args
    .trim()
    .split(/\s+/)
    .slice(1)
    .find((a) => !a.startsWith('-'))
  if (!script) return undefined
  return HOST_NAMES.exec(baseName(script))?.[1] ?? HOST_PACKAGES.find(([p]) => script.includes(p))?.[1]
}

/** How many parents up from the hook a Host is looked for, and how long `ps` may take in all. */
const DECIDED_DEPTH = 6
const DECIDED_TIMEOUT_MS = 500

/**
 * Whether sideby decided this session's Egress, so another guard should let it through. True only when
 * `DECIDED_BY_ENV` is `sideby:<pid>` and the nearest Host above this process (`claude`, `codex`, or Node or Bun running
 * one, within 6 parents) is that pid or its child: a Host started inside such a session inherits the variable but has
 * another parent, and is checked. When that Host's parent is a Host of the same family, the npm launcher that starts
 * the native binary, the launcher is taken instead. False whenever the process tree cannot be read (no `ps`, a timeout), so the caller
 * checks rather than trusting an inherited variable.
 */
export async function decidedBySideby(
  env: Env,
  deps: { pid?: number; ps?: ProcessLister; timeoutMs?: number } = {},
): Promise<boolean> {
  const m = /^sideby:([1-9]\d*)$/.exec(env[DECIDED_BY_ENV] ?? '')
  if (!m) return false
  const mark = Number(m[1])
  const ps = deps.ps ?? listProcesses
  const deadline = Date.now() + (deps.timeoutMs ?? DECIDED_TIMEOUT_MS)
  const left = () => Math.max(1, deadline - Date.now())
  try {
    const parent = new Map<number, number>()
    const comm = new Map<number, string>()
    for (const line of (await ps(['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'comm='], left())).split('\n')) {
      const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      if (!row) continue
      parent.set(Number(row[1]), Number(row[2]))
      comm.set(Number(row[1]), row[3]!)
    }
    const chain: number[] = []
    for (let pid = deps.pid ?? process.pid; chain.length < DECIDED_DEPTH; ) {
      const up = parent.get(pid)
      if (up === undefined || up <= 1) break
      chain.push(up)
      pid = up
    }
    // Arguments only for the Node or Bun processes among these parents, never for anything else on the machine.
    const interpreters = chain.filter((pid) => /^(node|bun)$/.test(baseName((comm.get(pid) ?? '').trim())))
    const args = new Map<number, string>()
    if (interpreters.length) {
      const out = await ps(['-o', 'pid=', '-o', 'args=', '-p', interpreters.join(',')], left())
      for (const line of out.split('\n')) {
        const row = /^\s*(\d+)\s+(.*)$/.exec(line)
        if (row) args.set(Number(row[1]), row[2]!)
      }
    }
    const family = (pid: number | undefined) =>
      pid === undefined ? undefined : hostFamily(comm.get(pid) ?? '', args.get(pid))
    const at = chain.findIndex((pid) => family(pid) !== undefined)
    if (at < 0) return false
    const launcher = chain[at + 1]
    const host = launcher !== undefined && family(launcher) === family(chain[at]) ? launcher : chain[at]!
    return host === mark || parent.get(host) === mark
  } catch {
    return false
  }
}

const set = (v: string | undefined) => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false'

/** True in CI, where a notice is noise and a check is a request nobody reads. */
export const inCi = (env: Record<string, string | undefined>): boolean =>
  set(env.CI) || set(env.CONTINUOUS_INTEGRATION) || set(env.BUILD_NUMBER)

/** The shared config format this package reads and writes; it grows only on an incompatible change. */
export const GUARD_CONFIG_VERSION = 1

const COUNTRY = /^[A-Z]{2}$/

/**
 * An address in one spelling: IPv4 as written, IPv6 in the WHATWG URL form (lowercase, compressed), so `2001:DB8::1`
 * and `2001:db8:0::1` match, and an IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) as its IPv4 address. Undefined for
 * anything that is not an IP address.
 */
export function normalizeIp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim()
  const kind = isIP(v)
  if (kind === 4) return v
  if (kind !== 6) return undefined
  let six: string
  try {
    six = new URL(`http://[${v}]/`).hostname.slice(1, -1)
  } catch {
    return undefined
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(six)
  if (!mapped) return six
  const [hi, lo] = [Number.parseInt(mapped[1] as string, 16), Number.parseInt(mapped[2] as string, 16)]
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.')
}

/** The SHA-256 the cache keeps for an address (of its normalized spelling). */
export const ipHashOf = (ip: string): string =>
  createHash('sha256')
    .update(normalizeIp(ip) ?? ip)
    .digest('hex')

/** `$XDG_DIR/network-guard` with the XDG fallback; a relative XDG value is ignored, as the spec says. */
function xdgPath(env: Env, variable: 'XDG_CONFIG_HOME' | 'XDG_CACHE_HOME', fallback: string): string {
  const base = env[variable]
  return join(base && isAbsolute(base) ? base : join(env.HOME || homedir(), fallback), 'network-guard')
}

/** The config file sideby and the plugin share: `$XDG_CONFIG_HOME/network-guard/config.json`. */
export const guardConfigPath = (env: Env = process.env): string =>
  join(xdgPath(env, 'XDG_CONFIG_HOME', '.config'), 'config.json')

/** The cache directory sideby and the plugin share: `$XDG_CACHE_HOME/network-guard`. */
export const guardCacheDir = (env: Env = process.env): string => xdgPath(env, 'XDG_CACHE_HOME', '.cache')

/**
 * The shared config as the file says now. `off`: no file, the switch is not `true`, or no valid country (its `allow`
 * keeps the valid codes so a settings page can show them). `newer`: a format this package does not know; the caller
 * treats it as "cannot tell". `unreadable`: the file exists but cannot be read or is not a JSON object; `reason` is
 * plain words and never quotes the file. `allowIp`: the exit addresses allowed besides the country (empty: any); when
 * the check is on, a value that is not a list of IP addresses makes the file `unreadable`, so a typo never opens it.
 */
export type GuardConfig =
  | { state: 'off'; allow: string[]; allowIp: string[] }
  | { state: 'on'; allow: string[]; allowIp: string[] }
  | { state: 'newer'; version: number }
  | { state: 'unreadable'; reason: string; allow?: string[]; allowIp?: string[] }

/** The shared config and a digest of the bytes it was read from (null: no file), for `writeGuardConfig`'s `expect`. */
export interface GuardConfigRead {
  config: GuardConfig
  digest: string | null
}

const digestOf = (bytes: Buffer | null): string | null =>
  bytes === null ? null : createHash('sha256').update(bytes).digest('hex')

/** The file's bytes, or null when it does not exist; other errors are thrown. */
async function readBytes(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** The parsed file as a JSON object, or the state it reads as when it is not one this version may change. */
function parseGuardConfig(text: string): { config: GuardConfig; object?: Record<string, unknown> } {
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch {
    // JSON.parse's message quotes the input, so it is never passed on.
    return { config: { state: 'unreadable', reason: 'the file is not JSON' } }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    return { config: { state: 'unreadable', reason: 'the file is not a JSON object' } }
  const c = config as { version?: unknown; guard?: unknown; allow?: unknown; allowIp?: unknown }
  if (c.version !== undefined) {
    if (typeof c.version !== 'number' || !Number.isInteger(c.version) || c.version < 1)
      return { config: { state: 'unreadable', reason: 'the version is not a whole number' } }
    if (c.version > GUARD_CONFIG_VERSION) return { config: { state: 'newer', version: c.version } }
  }
  const allow = Array.isArray(c.allow)
    ? c.allow.filter((x): x is string => typeof x === 'string' && COUNTRY.test(x))
    : []
  const state = c.guard === true && allow.length > 0 ? 'on' : 'off'
  const rawIp = c.allowIp === undefined ? [] : Array.isArray(c.allowIp) ? c.allowIp : null
  const valid = (rawIp ?? []).map(normalizeIp).filter((x): x is string => x !== undefined)
  const allowIp = [...new Set(valid)]
  const object = config as Record<string, unknown>
  // Checked against the switch itself, not `state`: a list that is meant to be on must never read as no list. The
  // file is still returned (with what is valid), so a writer that sets `allowIp` can repair it without losing keys.
  if (c.guard === true && (rawIp === null || valid.length !== rawIp.length))
    return {
      config: { state: 'unreadable', reason: 'allowIp is not a list of IP addresses', allow, allowIp },
      object,
    }
  return { config: { state, allow, allowIp }, object }
}

/** `readGuardConfig` with the digest of the bytes it read, so a later write can tell the file did not change. */
export async function readGuardConfigWithDigest(file: string): Promise<GuardConfigRead> {
  // The config may be a link a dotfiles manager keeps; reading through it is fine.
  let bytes: Buffer | null
  try {
    bytes = await readBytes(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return {
      config: { state: 'unreadable', reason: `the file could not be read${code ? ` (${code})` : ''}` },
      digest: null,
    }
  }
  if (bytes === null) return { config: { state: 'off', allow: [], allowIp: [] }, digest: null }
  return { config: parseGuardConfig(bytes.toString('utf8')).config, digest: digestOf(bytes) }
}

export async function readGuardConfig(file: string): Promise<GuardConfig> {
  return (await readGuardConfigWithDigest(file)).config
}

/**
 * Writes `guard`, `allow` and (when given) `allowIp` to the shared config atomically, with the current `version`. A link (a dotfiles manager's)
 * is followed and its target written; other keys of the file are kept; a new file is 600 in a new 700 directory, an
 * existing one keeps its mode. With `expect` (a `readGuardConfigWithDigest` digest, null for "no file") it writes only
 * while the file is still those bytes, checked again right before the rename, and otherwise returns `conflict` and
 * writes nothing: the caller reads again instead of overwriting a change it never saw. Refuses to turn the check on
 * with no country, a code that is not two capital letters, and a file of a newer format (it would be downgraded).
 */
export async function writeGuardConfig(
  file: string,
  config: { guard: boolean; allow: readonly string[]; allowIp?: readonly string[] },
  opts: { expect?: string | null } = {},
): Promise<'written' | 'conflict'> {
  const bad = config.allow.find((x) => typeof x !== 'string' || !COUNTRY.test(x))
  if (bad !== undefined) throw new Error(`not a two-letter country code: ${JSON.stringify(bad)}`)
  const badIp = config.allowIp?.find((x) => normalizeIp(x) === undefined)
  if (badIp !== undefined) throw new Error(`not an IP address: ${JSON.stringify(badIp)}`)
  if (config.guard && config.allow.length === 0)
    throw new Error('Network Guard cannot be turned on with no allowed country')
  const target = (await lstat(file).catch(() => null))?.isSymbolicLink()
    ? await realpath(file).catch(() => file)
    : file
  const bytes = await readBytes(target)
  const digest = digestOf(bytes)
  if (opts.expect !== undefined && opts.expect !== digest) return 'conflict'
  const now = bytes === null ? undefined : parseGuardConfig(bytes.toString('utf8'))
  if (now?.config.state === 'newer')
    throw new Error(`refusing to overwrite a newer config (version ${now.config.version}): ${file}`)
  const body: Record<string, unknown> = {
    ...now?.object,
    version: GUARD_CONFIG_VERSION,
    guard: config.guard,
    allow: [...config.allow],
  }
  // undefined keeps the file's list; an empty list removes the key.
  if (config.allowIp) {
    const ips = [...new Set(config.allowIp.map((x) => normalizeIp(x) as string))]
    if (ips.length) body.allowIp = ips
    else delete body.allowIp
  }
  const mode = bytes === null ? 0o600 : (await lstat(target)).mode & 0o777
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const wrote = await writeFileAtomic(
    target,
    `${JSON.stringify(body, null, 2)}\n`,
    mode,
    async () => digestOf(await readBytes(target)) === digest,
  )
  return wrote ? 'written' : 'conflict'
}

/** The vendors' own trace addresses: the same domains, and so the same route, as their model requests. */
export const TRACE = {
  anthropic: 'https://api.anthropic.com/cdn-cgi/trace',
  chatgpt: 'https://chatgpt.com/cdn-cgi/trace',
} as const

/** Where a session's Egress is checked, or why it is not. */
export type TraceTarget = { url: string } | { skip: 'third-party' | 'api-key' }

function officialHost(value: string | undefined, hosts: readonly string[]): boolean {
  if (!value) return true
  try {
    return hosts.includes(new URL(value).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * The trace address for a session not started by sideby, from its environment only (no credential file is read).
 * Only subscription logins are checked, as sideby does (its ADR-0079): an endpoint set to a third party or an API key
 * in the environment skips the check.
 */
export function traceTargetFromEnv(family: 'claude' | 'codex', env: Env): TraceTarget {
  if (family === 'claude') {
    if (!officialHost(env.ANTHROPIC_BASE_URL, ['api.anthropic.com'])) return { skip: 'third-party' }
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return { skip: 'api-key' }
    return { url: TRACE.anthropic }
  }
  if (!officialHost(env.OPENAI_BASE_URL, ['api.openai.com', 'chatgpt.com'])) return { skip: 'third-party' }
  if (env.OPENAI_API_KEY) return { skip: 'api-key' }
  return { url: TRACE.chatgpt }
}

export const TIMEOUT_MS = 3000
/**
 * Inside a session a check that cannot tell is asked again after these waits, before it blocks: a prompt the Host made
 * itself (a background task's notification) is not sent again once blocked, and a short outage would drop it.
 */
export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000] as const
/**
 * All tries of one in-session check end within this time: five requests of at most 3 seconds and the waits between
 * them. It stays under the 60-second timeout sideby and the plugin give their Claude hooks and Codex's 600-second
 * default.
 */
export const RETRY_BUDGET_MS = 30_000
/** A result this young is used as it is. */
export const FRESH_MS = 60_000
/** Up to this age a tool call goes on while a detached process refreshes the result. */
export const STALE_MS = 5 * 60_000

export type EgressStatus = 'ok' | 'blocked' | 'unknown'
/** When a check happens: before a Launch, before a prompt, or before a tool call . */
export type CheckMoment = 'launch' | 'prompt' | 'tool'

export interface EgressEntry {
  url: string
  /** ISO time of the request. */
  checkedAt: string
  /** Country code from `loc=`, absent when the check could not tell. */
  loc?: string
  /** SHA-256 of the address (`ipHashOf`); the address itself is never kept. */
  ipHash?: string
  /** When a check last saw another address than the one before. */
  ipChangedAt?: string
  /** Why the check could not tell, in plain words. */
  error?: string
  /** Hash of the machine's network addresses at the time of the check. */
  netPrint: string
}

export interface Verdict {
  status: EgressStatus
  entry: EgressEntry
  /** True when this call asked the network (not the cache). */
  fresh: boolean
  /** True when this call saw the address change. */
  ipChanged: boolean
  /** Requests this call made (more than one when it asked again after a check that could not tell). */
  attempts?: number
  /** Time from the first request to the answer, in milliseconds. */
  triedMs?: number
}

type Env = Record<string, string | undefined>

export type TraceFetcher = (url: string, env: Env, timeoutMs: number, userAgent?: string) => Promise<string>
export type Sleep = (ms: number) => Promise<unknown>

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

/** The key a cached result is kept under: the URL and the proxy settings, never their values in clear. */
export function cacheKey(url: string, env: Env): string {
  // Version the routing algorithm: an older direct result must not authorize a route the new rules send through a proxy.
  return sha(JSON.stringify(['proxy-selection-v2', url, ...PROXY_VARS.map((k) => env[k] ?? '')])).slice(0, 32)
}

/** A hash of the machine's own network addresses; it changes with Wi-Fi, a VPN or a TUN device. */
export function netPrint(read: typeof networkInterfaces = networkInterfaces): string {
  const all: string[] = []
  try {
    for (const [name, list] of Object.entries(read())) {
      for (const a of list ?? []) if (!a.internal) all.push(`${name}/${a.address}`)
    }
  } catch {
    // no interfaces readable: one constant print
  }
  return sha(all.sort().join('\n')).slice(0, 32)
}

export function parseTrace(text: string): { ip?: string; loc?: string } {
  const out: { ip?: string; loc?: string } = {}
  for (const line of text.split('\n')) {
    const [k, v] = line.split('=', 2)
    if (k === 'ip' && v) out.ip = v.trim()
    if (k === 'loc' && v && /^[A-Z]{2}$/.test(v.trim())) out.loc = v.trim()
  }
  return out
}

/**
 * One GET of an `https://` `url`, directly or through an `http://` proxy (CONNECT), as the Host would send it. Node's
 * own `fetch` does not follow the proxy variables. `userAgent` defaults to sideby's; the plugin passes its own.
 */
export const fetchTrace = (
  url: string,
  env: Env,
  timeoutMs: number,
  userAgent = 'sideby-network-guard',
): Promise<string> =>
  new Promise((resolve, reject) => {
    const target = new URL(url)
    const proxy = proxyFor(url, env)
    let done = false
    // Requests and sockets this call opened. A failure (a timeout included) destroys them, so no handle outlives the
    // call: a proxy that accepts and never answers would otherwise keep a hook process alive past the Host's timeout.
    const open: { destroy(): unknown }[] = []
    const finish = (err: Error | null, body?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) {
        for (const h of open) h.destroy()
        reject(err)
      } else resolve(body ?? '')
    }
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs)
    const read = (res: import('node:http').IncomingMessage) => {
      if ((res.statusCode ?? 0) >= 400) {
        res.resume()
        return finish(new Error(`HTTP ${res.statusCode}`))
      }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => {
        if (body.length < 4096) body += c
      })
      res.on('end', () => finish(null, body))
      res.on('error', (e) => finish(e))
    }
    const get = (socket?: import('node:tls').TLSSocket) => {
      const req = httpsRequest(
        {
          host: target.hostname,
          path: target.pathname + target.search,
          method: 'GET',
          headers: { 'user-agent': userAgent, accept: 'application/json, text/plain' },
          ...(socket ? { createConnection: () => socket } : {}),
        },
        read,
      )
      open.push(req)
      req.on('error', (e) => finish(e))
      req.end()
    }
    if (!proxy) return get()
    let p: URL
    try {
      p = new URL(proxy.includes('://') ? proxy : `http://${proxy}`)
    } catch {
      return finish(new Error('the proxy address is not a URL'))
    }
    if (p.protocol !== 'http:')
      return finish(new Error(`a ${p.protocol.replace(':', '')} proxy is not supported`))
    const headers: Record<string, string> = { host: `${target.hostname}:443` }
    if (p.username)
      headers['proxy-authorization'] =
        `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`
    const req = httpRequest({
      host: p.hostname,
      port: Number(p.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:443`,
      headers,
    })
    open.push(req)
    req.on('connect', (res, socket) => {
      open.push(socket)
      if (res.statusCode !== 200) {
        socket.destroy()
        return finish(new Error(`the proxy answered ${res.statusCode}`))
      }
      if (done) return
      const tls = tlsConnect({ socket, servername: target.hostname })
      open.push(tls)
      tls.on('error', (e) => finish(e))
      get(tls)
    })
    req.on('error', (e) => finish(e))
    req.end()
  })

/** Plain words for a failed request; never the proxy address or its password. */
function failure(err: unknown): string {
  const e = err as NodeJS.ErrnoException
  if (e?.message === 'timeout') return 'no answer within 3 seconds'
  if (e?.code === 'ECONNREFUSED') return 'the connection was refused (is the proxy running?)'
  if (e?.code === 'ENOTFOUND' || e?.code === 'EAI_AGAIN')
    return 'the address could not be looked up (offline?)'
  if (e?.message?.startsWith('HTTP ') || e?.message?.startsWith('the proxy') || e?.message?.startsWith('a '))
    return e.message
  return 'the request failed'
}

const entryFile = (dir: string, key: string) => join(dir, `${key}.json`)

export async function readEntry(dir: string, key: string): Promise<EgressEntry | null> {
  try {
    const v = JSON.parse(await readFile(entryFile(dir, key), 'utf8')) as EgressEntry
    return typeof v?.checkedAt === 'string' && typeof v.netPrint === 'string' ? v : null
  } catch {
    return null
  }
}

/**
 * Whether `loc` passes `allow` and, when `allowIp` is not empty, the address is one of them; without a country, or
 * without an address while addresses are listed, the check could not tell.
 */
export function judge(
  entry: EgressEntry,
  allow: readonly string[],
  allowIp: readonly string[] = [],
): EgressStatus {
  if (!entry.loc) return 'unknown'
  if (!allow.includes(entry.loc)) return 'blocked'
  if (!allowIp.length) return 'ok'
  if (!entry.ipHash) return 'unknown'
  return allowIp.some((ip) => ipHashOf(ip) === entry.ipHash) ? 'ok' : 'blocked'
}

/** True when the country passes but the address is not in `allowIp`: the block is about the address. */
export function blockedByIp(
  entry: EgressEntry,
  allow: readonly string[],
  allowIp: readonly string[] = [],
): boolean {
  return Boolean(entry.loc && allow.includes(entry.loc)) && judge(entry, allow, allowIp) === 'blocked'
}

/**
 * What to do with a cached result at `moment`: use it, use it and refresh in the background
 * (tool calls only), or check now.
 */
export function plan(
  entry: EgressEntry | null,
  allow: readonly string[],
  moment: CheckMoment,
  now: number,
  print: string,
  allowIp: readonly string[] = [],
): 'use' | 'refresh' | 'check' {
  if (!entry || entry.netPrint !== print || judge(entry, allow, allowIp) !== 'ok') return 'check'
  const age = now - Date.parse(entry.checkedAt)
  if (!(age >= 0)) return 'check'
  if (age <= FRESH_MS) return 'use'
  if (moment === 'tool' && age <= STALE_MS) return 'refresh'
  return 'check'
}

/** Asks the network once and keeps the answer; never throws. */
export async function refresh(opts: {
  url: string
  env: Env
  dir: string
  now?: () => Date
  fetcher?: TraceFetcher
  print?: string
  /** The `user-agent` of the request; `fetchTrace`'s default when not given. */
  userAgent?: string
}): Promise<{ entry: EgressEntry; ipChanged: boolean }> {
  const key = cacheKey(opts.url, opts.env)
  const before = await readEntry(opts.dir, key)
  const print = opts.print ?? netPrint()
  let entry: EgressEntry
  let ipChanged = false
  try {
    const t = parseTrace(await (opts.fetcher ?? fetchTrace)(opts.url, opts.env, TIMEOUT_MS, opts.userAgent))
    const at = (opts.now?.() ?? new Date()).toISOString()
    const ipHash = t.ip ? ipHashOf(t.ip) : undefined
    ipChanged = Boolean(ipHash && before?.ipHash && before.ipHash !== ipHash)
    const changedAt = ipChanged ? at : before?.ipChangedAt
    entry = {
      url: opts.url,
      checkedAt: at,
      ...(t.loc ? { loc: t.loc } : { error: 'the answer named no country' }),
      // Only this answer's address: an answer without one must not pass an address check on an older one.
      ...(ipHash ? { ipHash } : {}),
      ...(changedAt ? { ipChangedAt: changedAt } : {}),
      netPrint: print,
    }
  } catch (err) {
    entry = {
      url: opts.url,
      checkedAt: (opts.now?.() ?? new Date()).toISOString(),
      error: failure(err),
      ...(before?.ipHash ? { ipHash: before.ipHash } : {}),
      ...(before?.ipChangedAt ? { ipChangedAt: before.ipChangedAt } : {}),
      netPrint: print,
    }
  }
  try {
    await mkdir(opts.dir, { recursive: true, mode: 0o700 })
    await writeFileAtomic(entryFile(opts.dir, key), `${JSON.stringify(entry)}\n`, 0o600)
  } catch {
    // an unwritable cache only costs the next call another request
  }
  return { entry, ipChanged }
}

/**
 * The verdict at `moment`: from the cache when it is young enough, else from a request. `background` starts a
 * detached refresh for the tool-call middle tier; without it that tier checks now. Inside a session (`prompt`, `tool`)
 * a request that cannot tell is made again after each of `RETRY_DELAYS_MS` while the tries fit in `RETRY_BUDGET_MS`;
 * a country outside the list blocks at once. Before a Launch one request decides: the user is there to start again.
 */
export async function verdict(opts: {
  url: string
  env: Env
  allow: readonly string[]
  /** Exit addresses allowed besides the country; empty or absent: any. */
  allowIp?: readonly string[]
  dir: string
  moment: CheckMoment
  now?: () => Date
  fetcher?: TraceFetcher
  print?: string
  background?: () => void
  /** Waits between tries; tests replace it so they do not really wait. */
  sleep?: Sleep
  /** The `user-agent` of each request (the plugin passes its own); `fetchTrace`'s default when not given. */
  userAgent?: string
}): Promise<Verdict> {
  const key = cacheKey(opts.url, opts.env)
  const cached = await readEntry(opts.dir, key)
  const print = opts.print ?? netPrint()
  const clock = () => (opts.now?.() ?? new Date()).getTime()
  const now = clock()
  const allowIp = opts.allowIp ?? []
  const what = plan(cached, opts.allow, opts.moment, now, print, allowIp)
  if (cached && (what === 'use' || (what === 'refresh' && opts.background))) {
    if (what === 'refresh') opts.background?.()
    return { status: judge(cached, opts.allow, allowIp), entry: cached, fresh: false, ipChanged: false }
  }
  let { entry, ipChanged } = await refresh({ ...opts, print })
  let attempts = 1
  if (opts.moment !== 'launch') {
    for (const wait of RETRY_DELAYS_MS) {
      if (judge(entry, opts.allow, allowIp) !== 'unknown') break
      if (clock() - now + wait + TIMEOUT_MS > RETRY_BUDGET_MS) break
      await (opts.sleep ?? delay)(wait)
      const again = await refresh({ ...opts, print })
      entry = again.entry
      ipChanged ||= again.ipChanged
      attempts++
    }
  }
  return {
    status: judge(entry, opts.allow, allowIp),
    entry,
    fresh: true,
    ipChanged,
    attempts,
    triedMs: Math.max(0, clock() - now),
  }
}

const NAMES_ZH: Record<string, string> = {
  US: '美国',
  JP: '日本',
  SG: '新加坡',
  HK: '香港',
  TW: '台湾',
  KR: '韩国',
  GB: '英国',
  DE: '德国',
  FR: '法国',
  CA: '加拿大',
  AU: '澳大利亚',
  CN: '中国大陆',
  MO: '澳门',
  NL: '荷兰',
  IN: '印度',
  RU: '俄罗斯',
}

/** "香港（HK）" or "HK": a country for a sentence. */
export function countryLabel(code: string, zh: boolean): string {
  return zh && NAMES_ZH[code] ? `${NAMES_ZH[code]}（${code}）` : code
}

/** Whether messages for a hook or a terminal should be Chinese: the user's locale says so. */
export function prefersChinese(env: Env): boolean {
  return /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || '')
}

/** A failure reason from `refresh` in the user's language (the cache keeps the English one). */
function reasonZh(reason: string): string {
  const m = /^(?:the proxy answered|HTTP) (\d+)$/.exec(reason)
  if (m) return reason.startsWith('HTTP') ? `服务器返回 ${m[1]}` : `代理返回 ${m[1]}`
  const p = /^a (\w+) proxy is not supported$/.exec(reason)
  if (p) return `不支持 ${p[1]} 代理`
  return (
    {
      'no answer within 3 seconds': '3 秒内没有回应',
      'the connection was refused (is the proxy running?)': '连接被拒绝，代理开着吗',
      'the address could not be looked up (offline?)': '域名解析失败，断网了吗',
      'the answer named no country': '回应里没有国家或地区',
      'the proxy address is not a URL': '代理地址写得不对',
      'the request failed': '请求失败',
    }[reason] ?? reason
  )
}

/** Who runs the check: the words for skipping it or turning it off differ. */
export type GuardProduct = 'sideby' | 'network-guard'

/**
 * What the user reads when Network Guard stops something: what happened, why, what to do.
 * `at`: `prompt`/`tool` inside a session, `launch` before one. `product` (default `sideby`) picks the words for
 * skipping or turning the check off; `ref` (an Account) is used only by sideby, `settings` (how to open the settings
 * page, such as a slash command) only by `network-guard`.
 */
export function blockMessage(
  v: Pick<Verdict, 'status' | 'entry' | 'attempts' | 'triedMs'>,
  allow: readonly string[],
  opts: {
    ref?: string
    at: CheckMoment
    zh: boolean
    proxy?: string
    product?: GuardProduct
    settings?: string
    /** The config's `allowIp`, so a block about the address says so (the addresses themselves are never shown). */
    allowIp?: readonly string[]
  },
): string {
  const sideby = (opts.product ?? 'sideby') === 'sideby'
  const byIp = v.status === 'blocked' && blockedByIp(v.entry, allow, opts.allowIp)
  const lockZh = !byIp
    ? ''
    : sideby
      ? '要允许现在这个 IP：运行 `sideby network ip lock`。'
      : '要允许现在这个 IP：在 Network Guard 配置页点「加入当前 IP」。'
  const lockEn = !byIp
    ? ''
    : sideby
      ? ' To allow the current address, run `sideby network ip lock`.'
      : ' To allow the current address, choose "Add current IP" on the Network Guard settings page.'
  const settings = opts.settings ? ` (\`${opts.settings}\`)` : ''
  const settingsZh = opts.settings ? `（\`${opts.settings}\`）` : ''
  const ref = opts.ref || '<account>'
  const allowed = allow.map((c) => countryLabel(c, opts.zh)).join(opts.zh ? '、' : ', ')
  const skip = `sideby run ${ref} --ignore-network`
  const reason = v.entry.error ?? 'no answer within 3 seconds'
  const tries = v.attempts ?? 1
  const secs = Math.max(1, Math.round((v.triedMs ?? 0) / 1000))
  const route = opts.proxy ?? 'direct'
  const routeZh = route === 'direct' ? '本次检查使用直连（direct）。' : `本次检查使用代理 \`${route}\`。`
  const unsupported = /^(?!http:)[a-z][a-z\d+.-]*:\/\//i.test(route)
  const protocolNextZh = unsupported ? '当前 Guard 只支持 HTTP CONNECT；请配置 HTTP 代理或直连后再重试。' : ''
  const restartZh = opts.at === 'launch' ? '' : '如果刚改过代理环境，旧会话可能要重开才能继承。'
  if (opts.zh) {
    const tried = tries > 1 ? `试了 ${tries} 次（约 ${secs} 秒）仍` : ''
    const what =
      v.status === 'unknown'
        ? `已拦截：${tried}没能确认网络出口（${reasonZh(reason)}），可能是代理没开或断网。`
        : byIp
          ? `已拦截：现在的出口 IP 不在允许的 IP 里（出口国家是${countryLabel(v.entry.loc ?? '?', true)}），代理可能换了节点，或节点换了 IP。`
          : `已拦截：现在的网络出口在${countryLabel(v.entry.loc ?? '?', true)}，不在允许的地区（${allowed}）里。`
    const next =
      opts.at === 'launch'
        ? '检查代理是否开着、节点是否正确，然后再启动。'
        : opts.at === 'prompt'
          ? '检查代理是否开着、节点是否正确，然后重新发送这条消息。'
          : '检查代理是否开着、节点是否正确，然后让它继续。'
    // Inside a session `--ignore-network` only helps a new one; turning the check off reaches this one at once.
    const skipZh = !sideby
      ? `不想检查了：在 Network Guard 配置页${settingsZh}关掉检查，正在运行的会话也会马上放行。`
      : opts.at === 'launch'
        ? `临时跳过：\`${skip}\`。`
        : `不想检查了：运行 \`sideby network off --yes\`，正在运行的会话也会马上放行；只跳过一次就新开会话：\`${skip}\`。`
    return `${what}${routeZh}${next}${protocolNextZh}${restartZh}${lockZh}${skipZh}`
  }
  const tried = tries > 1 ? ` after ${tries} tries in about ${secs} s` : ''
  const what =
    v.status === 'unknown'
      ? `Blocked: ${sideby ? 'sideby' : 'Network Guard'} could not tell this network's exit${tried} (${reason}); the proxy may be off or the network down.`
      : byIp
        ? `Blocked: this network exits from an address that is not in the allowed list (country ${v.entry.loc}); the proxy may have switched nodes, or the node changed its address.`
        : `Blocked: this network exits in ${v.entry.loc}, which is not an allowed country (${allowed}).`
  const next =
    opts.at === 'launch'
      ? 'Check that the proxy is on and the node is right, then start again.'
      : opts.at === 'prompt'
        ? 'Check that the proxy is on and the node is right, then send the message again.'
        : 'Check that the proxy is on and the node is right, then let it continue.'
  const routeEn =
    route === 'direct'
      ? 'This check used a direct connection (direct).'
      : `This check used proxy \`${route}\`.`
  const protocolNextEn = unsupported
    ? ' Network Guard supports HTTP CONNECT only; configure an HTTP proxy or a direct connection, then retry.'
    : ''
  const restartEn =
    opts.at === 'launch'
      ? ''
      : ' If you just changed the proxy environment, an older session may need restarting to inherit it.'
  const skipEn = !sideby
    ? `To stop checking, turn Network Guard off on its settings page${settings}; sessions already running follow it at once.`
    : opts.at === 'launch'
      ? `To skip once: \`${skip}\`.`
      : `To stop checking, run \`sideby network off --yes\`; sessions already running follow it at once. To skip once, start a new session: \`${skip}\`.`
  return `${what} ${routeEn} ${next}${protocolNextEn}${restartEn}${lockEn} ${skipEn}`
}
