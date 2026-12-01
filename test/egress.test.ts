// Network Guard's check, ported from sideby's egress tests. Every request goes through a fake fetcher or a local
// socket; no test asks the network.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { type AddressInfo, createServer as createTcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  blockedByIp,
  blockMessage,
  cacheKey,
  DECIDED_BY_ENV,
  decidedByMark,
  decidedBySideby,
  type EgressEntry,
  FRESH_MS,
  fetchTrace,
  guardCacheDir,
  guardConfigPath,
  ipHashOf,
  judge,
  netPrint,
  normalizeIp,
  PROXY_VARS,
  parseTrace,
  plan,
  proxyFor,
  RETRY_BUDGET_MS,
  readGuardConfig,
  readGuardConfigWithDigest,
  refresh,
  STALE_MS,
  TRACE,
  traceTargetFromEnv,
  verdict,
  writeFileAtomic,
  writeGuardConfig,
} from '../src/egress.ts'

const URL_A = 'https://api.anthropic.com/cdn-cgi/trace'
const trace =
  (loc: string, ip = '203.0.113.7') =>
  async () =>
    `fl=1\nh=x\nip=${ip}\nts=1\nloc=${loc}\ncolo=SIN\n`
const at = (ms: number) => () => new Date(ms)
const T0 = Date.parse('2026-10-27T00:00:00Z')

const entry = (o: Partial<EgressEntry> = {}): EgressEntry => ({
  url: URL_A,
  checkedAt: new Date(T0).toISOString(),
  loc: 'US',
  netPrint: 'p1',
  ...o,
})

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'network-portal-egress-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('proxyFor', () => {
  it('takes HTTPS_PROXY first, then ALL_PROXY, and honours NO_PROXY', () => {
    assert.equal(proxyFor(URL_A, {}), null)
    assert.equal(proxyFor(URL_A, { HTTPS_PROXY: 'http://127.0.0.1:7890' }), 'http://127.0.0.1:7890')
    assert.equal(proxyFor(URL_A, { HTTPS_PROXY: 'http://a:1', NO_PROXY: 'localhost,.anthropic.com' }), null)
  })
})

describe('cache key and print', () => {
  it('differs by proxy setting and never holds the proxy in clear', () => {
    const a = cacheKey(URL_A, { HTTPS_PROXY: 'http://user:secret@10.0.0.1:1' })
    assert.notEqual(a, cacheKey(URL_A, {}))
    assert.ok(!a.includes('secret'))
  })
  it('keeps the key sideby writes, so both read one cache', () => {
    assert.equal(
      cacheKey(URL_A, { HTTPS_PROXY: 'http://127.0.0.1:7890' }),
      'fb57795dbe7a5cc756fad91506b01443',
    )
  })
  it('invalidates entries written before the NO_PROXY port semantics changed', () => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'api.anthropic.com:8443' }
    const legacy = createHash('sha256')
      .update(JSON.stringify([URL_A, ...PROXY_VARS.map((k) => env[k as keyof typeof env] ?? '')]))
      .digest('hex')
      .slice(0, 32)
    assert.notEqual(cacheKey(URL_A, env), legacy)
  })
  it('changes with the interfaces and ignores loopback', () => {
    const i = (addr: string) =>
      ({
        en0: [{ address: addr, internal: false }],
        lo0: [{ address: '127.0.0.1', internal: true }],
      }) as unknown as ReturnType<typeof import('node:os').networkInterfaces>
    assert.equal(
      netPrint(() => i('10.0.0.2')),
      netPrint(() => i('10.0.0.2')),
    )
    assert.notEqual(
      netPrint(() => i('10.0.0.2')),
      netPrint(() => i('10.0.0.3')),
    )
  })
})

describe('parseTrace and judge', () => {
  it('reads ip and a two-letter loc only', async () => {
    assert.deepEqual(parseTrace(await trace('SG')()), { ip: '203.0.113.7', loc: 'SG' })
    assert.deepEqual(parseTrace('loc=XX1\n'), {})
  })
  it('blocks a country outside the list and cannot tell without one', () => {
    assert.equal(judge(entry(), ['US']), 'ok')
    assert.equal(judge(entry({ loc: 'HK' }), ['US', 'JP']), 'blocked')
    const { loc: _, ...none } = entry()
    assert.equal(judge(none, ['US']), 'unknown')
  })
})

describe('allowIp', () => {
  it('spells an address one way and rejects anything else', () => {
    assert.equal(normalizeIp(' 203.0.113.7 '), '203.0.113.7')
    assert.equal(normalizeIp('2001:DB8:0:0::1'), '2001:db8::1')
    assert.equal(ipHashOf('2001:db8::1'), ipHashOf('2001:DB8:0::1'))
    for (const bad of ['203.0.113', 'example.com', '', 7, null]) assert.equal(normalizeIp(bad), undefined)
  })
  it('passes only a listed address once the country passes, and cannot tell without one', () => {
    const e = entry({ ipHash: ipHashOf('203.0.113.7') })
    assert.equal(judge(e, ['US'], ['198.51.100.1', '203.0.113.7']), 'ok')
    assert.equal(judge(e, ['US'], ['198.51.100.1']), 'blocked')
    assert.equal(blockedByIp(e, ['US'], ['198.51.100.1']), true)
    assert.equal(judge(entry({ loc: 'HK', ipHash: e.ipHash }), ['US'], ['203.0.113.7']), 'blocked')
    assert.equal(blockedByIp(entry({ loc: 'HK', ipHash: e.ipHash }), ['US'], ['203.0.113.7']), false)
    assert.equal(judge(entry(), ['US'], ['203.0.113.7']), 'unknown')
    assert.equal(judge(entry(), ['US'], []), 'ok')
  })
  it('rechecks a cached pass against a new list and does not retry a listed-address miss', async () => {
    await withTempDir(async (dir) => {
      const base = { url: URL_A, env: {}, allow: ['SG'], dir, print: 'p1', moment: 'prompt' as const }
      assert.equal((await verdict({ ...base, fetcher: trace('SG'), now: at(T0) })).status, 'ok')
      let calls = 0
      const counted = (ip: string) => async () => {
        calls++
        return trace('SG', ip)()
      }
      const v = await verdict({
        ...base,
        allowIp: ['198.51.100.1'],
        fetcher: counted('203.0.113.7'),
        now: at(T0 + 1000),
      })
      assert.equal(v.status, 'blocked')
      assert.equal(v.fresh, true, 'a cached pass under another list is asked again')
      assert.equal(calls, 1, 'a listed-address miss is not retried')
      const moved = await verdict({
        ...base,
        allowIp: ['198.51.100.9'],
        fetcher: counted('198.51.100.9'),
        now: at(T0 + 2000),
      })
      assert.equal(moved.status, 'ok')
    })
  })
  it('reads, writes and keeps the list in the shared config', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'config.json')
      await writeGuardConfig(file, {
        guard: true,
        allow: ['SG'],
        allowIp: ['2001:DB8::1', '203.0.113.7', '203.0.113.7'],
      })
      assert.deepEqual(await readGuardConfig(file), {
        state: 'on',
        allow: ['SG'],
        allowIp: ['2001:db8::1', '203.0.113.7'],
      })
      await writeGuardConfig(file, { guard: true, allow: ['SG', 'JP'] })
      assert.deepEqual((await readGuardConfig(file)) as { allowIp: string[] }, {
        state: 'on',
        allow: ['SG', 'JP'],
        allowIp: ['2001:db8::1', '203.0.113.7'],
      })
      await writeGuardConfig(file, { guard: true, allow: ['SG'], allowIp: [] })
      assert.equal('allowIp' in JSON.parse(await readFile(file, 'utf8')), false)
      await assert.rejects(
        writeGuardConfig(file, { guard: true, allow: ['SG'], allowIp: ['1.2.3'] }),
        /not an IP/,
      )
      await writeFile(file, JSON.stringify({ version: 1, guard: true, allow: ['SG'], allowIp: ['1.2.3'] }))
      assert.deepEqual(await readGuardConfig(file), {
        state: 'unreadable',
        reason: 'allowIp is not a list of IP addresses',
        allow: ['SG'],
        allowIp: [],
      })
      await writeFile(
        file,
        JSON.stringify({ version: 1, guard: true, allow: ['SG'], allowIp: '203.0.113.7' }),
      )
      assert.equal((await readGuardConfig(file)).state, 'unreadable')
      await writeFile(
        file,
        JSON.stringify({ version: 1, guard: false, allow: ['SG'], allowIp: ['1.2.3', '203.0.113.7'] }),
      )
      assert.deepEqual(await readGuardConfig(file), { state: 'off', allow: ['SG'], allowIp: ['203.0.113.7'] })
    })
  })
  it('folds an IPv4-mapped address, accepts duplicates and fails closed while the switch is on', async () => {
    assert.equal(normalizeIp('::ffff:192.0.2.1'), '192.0.2.1')
    assert.equal(ipHashOf('::FFFF:c000:0201'), ipHashOf('192.0.2.1'))
    await withTempDir(async (dir) => {
      const file = join(dir, 'config.json')
      const put = (o: object) => writeFile(file, JSON.stringify({ version: 1, ...o }))
      await put({
        guard: true,
        allow: ['SG'],
        allowIp: ['192.0.2.1', '192.0.2.1', '2001:db8::1', '2001:DB8:0::1'],
      })
      assert.deepEqual(await readGuardConfig(file), {
        state: 'on',
        allow: ['SG'],
        allowIp: ['192.0.2.1', '2001:db8::1'],
      })
      await put({ guard: true, allow: ['sg'], allowIp: ['192.0.2'] })
      assert.equal(
        (await readGuardConfig(file)).state,
        'unreadable',
        'on with no valid country still checks the list',
      )
      await put({ guard: true, allow: ['SG'], allowIp: ['192.0.2', '192.0.2.1'], note: 'kept' })
      await writeGuardConfig(file, { guard: true, allow: ['SG', 'JP'] })
      const kept = JSON.parse(await readFile(file, 'utf8'))
      assert.deepEqual(
        [kept.allowIp, kept.note],
        [['192.0.2', '192.0.2.1'], 'kept'],
        'a write without a list never drops it',
      )
      assert.equal((await readGuardConfig(file)).state, 'unreadable')
      await writeGuardConfig(file, { guard: true, allow: ['SG'], allowIp: ['192.0.2.1'] })
      assert.deepEqual(await readGuardConfig(file), { state: 'on', allow: ['SG'], allowIp: ['192.0.2.1'] })
    })
  })
  it('does not pass an address check on an older address when the answer has none', async () => {
    await withTempDir(async (dir) => {
      const opts = { url: URL_A, env: {}, dir, print: 'p1' }
      await refresh({ ...opts, fetcher: trace('SG'), now: at(T0) })
      const { entry: e } = await refresh({ ...opts, fetcher: async () => 'loc=SG\n', now: at(T0 + 1000) })
      assert.equal(e.ipHash, undefined)
      assert.equal(judge(e, ['SG'], ['203.0.113.7']), 'unknown')
    })
  })
  it('says a block is about the address without showing it', () => {
    const v = { status: 'blocked' as const, entry: entry({ loc: 'SG', ipHash: ipHashOf('198.51.100.9') }) }
    const opts = { at: 'prompt' as const, zh: true, allowIp: ['203.0.113.7'] }
    const plugin = blockMessage(v, ['SG'], {
      ...opts,
      product: 'network-guard',
      settings: 'http://127.0.0.1:47816/?t=x',
    })
    assert.match(plugin, /^已拦截：现在的出口 IP 不在允许的 IP 里（出口国家是新加坡（SG））/)
    assert.match(plugin, /加入当前 IP/)
    assert.doesNotMatch(plugin, /203\.0\.113\.7|198\.51\.100\.9/)
    assert.match(blockMessage(v, ['SG'], opts), /sideby network ip lock/)
    assert.match(blockMessage(v, ['SG'], { ...opts, zh: false }), /not in the allowed list/)
    assert.match(blockMessage({ ...v, entry: entry({ loc: 'HK' }) }, ['SG'], opts), /网络出口在香港/)
  })
})

describe('plan: when to ask', () => {
  const e = entry()
  it('uses a result up to 60 seconds old at every moment', () => {
    for (const m of ['launch', 'prompt', 'tool'] as const)
      assert.equal(plan(e, ['US'], m, T0 + FRESH_MS, 'p1'), 'use')
  })
  it('between 60 seconds and 5 minutes refreshes in the background only for a tool call', () => {
    const t = T0 + FRESH_MS + 1
    assert.equal(plan(e, ['US'], 'tool', t, 'p1'), 'refresh')
    assert.equal(plan(e, ['US'], 'tool', T0 + STALE_MS, 'p1'), 'refresh')
    assert.equal(plan(e, ['US'], 'prompt', t, 'p1'), 'check')
    assert.equal(plan(e, ['US'], 'launch', t, 'p1'), 'check')
  })
  it('asks now beyond 5 minutes, after a failed result, after a network change and without a result', () => {
    assert.equal(plan(e, ['US'], 'tool', T0 + STALE_MS + 1, 'p1'), 'check')
    assert.equal(plan(entry({ loc: 'HK' }), ['US'], 'tool', T0, 'p1'), 'check')
    assert.equal(plan(e, ['US'], 'tool', T0, 'p2'), 'check')
    assert.equal(plan(null, ['US'], 'tool', T0, 'p1'), 'check')
    assert.equal(plan(e, ['US'], 'tool', T0 - 1, 'p1'), 'check', 'a result from the future is not trusted')
  })
})

describe('verdict and refresh', () => {
  it('asks once, keeps country and an address hash only, then answers from the cache', async () => {
    await withTempDir(async (root) => {
      const dir = join(root, 'state')
      let calls = 0
      const fetcher = async () => {
        calls++
        return trace('US')()
      }
      const o = { url: URL_A, env: {}, allow: ['US'], dir, moment: 'prompt' as const, fetcher, print: 'p1' }
      const v1 = await verdict({ ...o, now: at(T0) })
      assert.equal(v1.status, 'ok')
      assert.equal(v1.fresh, true)
      const v2 = await verdict({ ...o, now: at(T0 + 1000) })
      assert.equal(v2.fresh, false)
      assert.equal(calls, 1)
      const [file] = await readdir(dir)
      assert.equal(file, `${cacheKey(URL_A, {})}.json`)
      const text = await readFile(join(dir, file!), 'utf8')
      assert.ok(!text.includes('203.0.113.7'), 'the address is never kept')
      assert.match(text, /"loc":"US"/)
      assert.equal((await stat(join(dir, file!))).mode & 0o777, 0o600)
      assert.equal((await stat(dir)).mode & 0o777, 0o700)
    })
  })

  it('starts a background refresh for a tool call in the middle tier and still answers', async () => {
    await withTempDir(async (root) => {
      const dir = join(root, 'state')
      await refresh({ url: URL_A, env: {}, dir, fetcher: trace('US'), print: 'p1', now: at(T0) })
      let started = 0
      const v = await verdict({
        url: URL_A,
        env: {},
        allow: ['US'],
        dir,
        moment: 'tool',
        fetcher: async () => assert.fail('no request in this tier'),
        print: 'p1',
        now: at(T0 + FRESH_MS + 5),
        background: () => started++,
      })
      assert.equal(v.status, 'ok')
      assert.equal(started, 1)
    })
  })

  it('cannot tell when the request fails, and says why without the proxy', async () => {
    await withTempDir(async (root) => {
      const v = await verdict({
        url: URL_A,
        env: { HTTPS_PROXY: 'http://user:secret@127.0.0.1:9' },
        allow: ['US'],
        dir: join(root, 'state'),
        moment: 'launch',
        fetcher: async () => {
          throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' })
        },
        print: 'p1',
      })
      assert.equal(v.status, 'unknown')
      assert.equal(v.attempts, 1, 'before a Launch one request decides')
      assert.match(v.entry.error ?? '', /refused/)
      assert.ok(!JSON.stringify(v).includes('secret'))
    })
  })

  it('inside a session asks again after 1, 2, 4 and 8 seconds, and the first country decides', async () => {
    await withTempDir(async (root) => {
      const waits: number[] = []
      let calls = 0
      const v = await verdict({
        url: URL_A,
        env: {},
        allow: ['US'],
        dir: join(root, 'state'),
        moment: 'prompt',
        print: 'p1',
        now: at(T0),
        sleep: async (ms) => waits.push(ms),
        fetcher: async () => {
          calls++
          if (calls < 3) throw new Error('timeout')
          return trace('US')()
        },
      })
      assert.equal(v.status, 'ok')
      assert.equal(v.attempts, 3)
      assert.deepEqual(waits, [1000, 2000])
    })
  })

  it('gives up within the retry budget and still blocks; a country outside the list blocks at once', async () => {
    await withTempDir(async (root) => {
      let t = T0
      const waits: number[] = []
      const o = {
        url: URL_A,
        env: {},
        allow: ['US'],
        moment: 'tool' as const,
        print: 'p1',
        now: () => new Date(t),
      }
      const v = await verdict({
        ...o,
        dir: join(root, 'a'),
        sleep: async (ms) => {
          waits.push(ms)
          t += ms
        },
        fetcher: async () => {
          t += 3000
          throw new Error('timeout')
        },
      })
      assert.equal(v.status, 'unknown')
      assert.equal(v.attempts, 5)
      assert.deepEqual(waits, [1000, 2000, 4000, 8000])
      assert.ok((v.triedMs ?? 0) <= RETRY_BUDGET_MS)
      let calls = 0
      const hk = await verdict({
        ...o,
        dir: join(root, 'b'),
        sleep: async () => assert.fail('no wait for a country outside the list'),
        fetcher: async () => {
          calls++
          return trace('HK')()
        },
      })
      assert.equal(hk.status, 'blocked')
      assert.equal(calls, 1)
    })
  })

  it('notes an address change and keeps the time', async () => {
    await withTempDir(async (root) => {
      const dir = join(root, 'state')
      const o = { url: URL_A, env: {}, dir, print: 'p1' }
      const a = await refresh({ ...o, fetcher: trace('US', '198.51.100.1'), now: at(T0) })
      assert.equal(a.ipChanged, false)
      const b = await refresh({ ...o, fetcher: trace('US', '198.51.100.2'), now: at(T0 + 1) })
      assert.equal(b.ipChanged, true)
      assert.equal(b.entry.ipChangedAt, new Date(T0 + 1).toISOString())
      const c = await refresh({ ...o, fetcher: trace('US', '198.51.100.2'), now: at(T0 + 2) })
      assert.equal(c.ipChanged, false)
      assert.equal(c.entry.ipChangedAt, new Date(T0 + 1).toISOString())
    })
  })
})

describe('user agent', () => {
  it("passes the caller's user-agent through verdict and refresh to the request", async () => {
    await withTempDir(async (dir) => {
      const seen: (string | undefined)[] = []
      const fetcher = async (_u: string, _e: unknown, _t: number, ua?: string) => {
        seen.push(ua)
        return 'loc=US\n'
      }
      await verdict({
        url: URL_A,
        env: {},
        allow: ['US'],
        dir,
        moment: 'launch',
        fetcher,
        print: 'p',
        userAgent: 'network-guard-plugin',
      })
      await refresh({ url: URL_A, env: {}, dir, fetcher, print: 'p' })
      assert.deepEqual(seen, ['network-guard-plugin', undefined])
    })
  })
})

describe('fetchTrace', () => {
  it('goes through an http proxy with CONNECT and reports its refusal', async () => {
    const seen: string[] = []
    const server = createServer()
    server.on('connect', (req, socket) => {
      seen.push(req.url ?? '')
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    try {
      await assert.rejects(
        fetchTrace(URL_A, { HTTPS_PROXY: `http://127.0.0.1:${port}` }, 3000),
        /the proxy answered 403/,
      )
      assert.deepEqual(seen, ['api.anthropic.com:443'])
    } finally {
      server.close()
    }
  })
  // A proxy that accepts and then says nothing, before or after the tunnel opens: the timeout must close the client's
  // socket, or the leftover handle keeps a hook process alive past the Host's hook timeout.
  for (const stage of ['before the tunnel', 'inside the tunnel'] as const) {
    it(`closes its connection on a timeout when the proxy goes silent ${stage}`, async () => {
      let closed!: () => void
      const gone = new Promise<void>((r) => {
        closed = r
      })
      const held: Socket[] = []
      const server = createTcpServer((socket) => {
        held.push(socket)
        socket.resume() // read, so the client's end of the connection is seen
        socket.on('error', () => {})
        socket.on('close', () => closed())
        if (stage === 'inside the tunnel')
          socket.once('data', () => socket.write('HTTP/1.1 200 Connection established\r\n\r\n'))
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const port = (server.address() as AddressInfo).port
      try {
        const t0 = Date.now()
        await assert.rejects(fetchTrace(URL_A, { HTTPS_PROXY: `http://127.0.0.1:${port}` }, 150), /timeout/)
        let wait: NodeJS.Timeout | undefined
        const stillOpen = new Promise((_, no) => {
          wait = setTimeout(() => no(new Error('the client socket is still open')), 1000)
        })
        await Promise.race([gone, stillOpen])
        clearTimeout(wait)
        assert.ok(Date.now() - t0 < 1500)
      } finally {
        for (const s of held) s.destroy()
        server.close()
      }
    })
  }
  it('refuses a proxy kind it cannot speak', async () => {
    await assert.rejects(fetchTrace(URL_A, { ALL_PROXY: 'socks5://127.0.0.1:1080' }, 3000), /socks5 proxy/)
  })
})

describe('blockMessage', () => {
  const v = { status: 'blocked' as const, entry: entry({ loc: 'HK' }) }
  const { loc: _, ...none } = entry({ error: 'no answer within 3 seconds' })
  it('says what happened, why and what to do, in Chinese or English', () => {
    const zh = blockMessage(v, ['US', 'JP'], { ref: 'cc008', at: 'prompt', zh: true })
    assert.match(zh, /香港（HK）/)
    assert.match(zh, /美国（US）、日本（JP）/)
    assert.match(zh, /重新发送这条消息/)
    assert.match(zh, /sideby run cc008 --ignore-network/)
    assert.match(zh, /sideby network off --yes/)
    const en = blockMessage(v, ['US'], { ref: 'cc008', at: 'launch', zh: false })
    assert.match(en, /exits in HK/)
    assert.match(en, /start again/)
    assert.doesNotMatch(en, /network off/)
    const tool = blockMessage(v, ['US'], { ref: 'cc008', at: 'tool', zh: false })
    assert.match(tool, /run `sideby network off --yes`; sessions already running follow it at once/)
  })
  it('says it could not tell when there is no country', () => {
    const zh = blockMessage({ status: 'unknown', entry: none }, ['US'], { at: 'tool', zh: true })
    assert.match(zh, /没能确认网络出口（3 秒内没有回应）/)
    const tried = { status: 'unknown' as const, entry: none, attempts: 5, triedMs: 29_600 }
    const en = blockMessage(tried, ['US'], { at: 'prompt', zh: false })
    assert.match(
      en,
      /could not tell this network's exit after 5 tries in about 30 s \(no answer within 3 seconds\)/,
    )
  })
  it("keeps sideby's words exactly by default", () => {
    assert.equal(
      blockMessage(v, ['US', 'JP'], { ref: 'cc008', at: 'prompt', zh: true, proxy: 'http://127.0.0.1:7890' }),
      '已拦截：现在的网络出口在香港（HK），不在允许的地区（美国（US）、日本（JP））里。本次检查使用代理 `http://127.0.0.1:7890`。检查代理是否开着、节点是否正确，然后重新发送这条消息。如果刚改过代理环境，旧会话可能要重开才能继承。不想检查了：运行 `sideby network off --yes`，正在运行的会话也会马上放行；只跳过一次就新开会话：`sideby run cc008 --ignore-network`。',
    )
    assert.equal(
      blockMessage({ status: 'unknown', entry: none, attempts: 5, triedMs: 29_600 }, ['US'], {
        at: 'tool',
        zh: false,
      }),
      "Blocked: sideby could not tell this network's exit after 5 tries in about 30 s (no answer within 3 seconds); the proxy may be off or the network down. This check used a direct connection (direct). Check that the proxy is on and the node is right, then let it continue. If you just changed the proxy environment, an older session may need restarting to inherit it. To stop checking, run `sideby network off --yes`; sessions already running follow it at once. To skip once, start a new session: `sideby run <account> --ignore-network`.",
    )
    assert.equal(
      blockMessage(v, ['US'], { ref: 'cc008', at: 'launch', zh: false, proxy: 'socks5://127.0.0.1:1080' }),
      'Blocked: this network exits in HK, which is not an allowed country (US). This check used proxy `socks5://127.0.0.1:1080`. Check that the proxy is on and the node is right, then start again. Network Guard supports HTTP CONNECT only; configure an HTTP proxy or a direct connection, then retry. To skip once: `sideby run cc008 --ignore-network`.',
    )
  })
  it('names no sideby command for the network-guard plugin', () => {
    for (const zh of [true, false])
      for (const at of ['prompt', 'tool', 'launch'] as const)
        for (const status of ['blocked', 'unknown'] as const) {
          const text = blockMessage({ status, entry: status === 'blocked' ? v.entry : none }, ['US'], {
            at,
            zh,
            product: 'network-guard',
            settings: '/network-guard:settings',
          })
          assert.doesNotMatch(text, /sideby/)
          assert.match(text, /`\/network-guard:settings`/)
        }
    assert.match(
      blockMessage({ status: 'unknown', entry: none }, ['US'], {
        at: 'tool',
        zh: false,
        product: 'network-guard',
      }),
      /^Blocked: Network Guard could not tell .* turn Network Guard off on its settings page; sessions already running follow it at once\.$/,
    )
  })
})

describe('shared config', () => {
  it('lives under the XDG config and cache homes, with the home fallback', () => {
    assert.equal(guardConfigPath({ HOME: '/h' }), '/h/.config/network-guard/config.json')
    assert.equal(guardConfigPath({ HOME: '/h', XDG_CONFIG_HOME: '/x' }), '/x/network-guard/config.json')
    assert.equal(
      guardConfigPath({ HOME: '/h', XDG_CONFIG_HOME: 'rel' }),
      '/h/.config/network-guard/config.json',
    )
    assert.equal(guardCacheDir({ HOME: '/h' }), '/h/.cache/network-guard')
    assert.equal(guardCacheDir({ HOME: '/h', XDG_CACHE_HOME: '/c' }), '/c/network-guard')
  })

  it('reads the four states', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'config.json')
      const put = (v: unknown) => writeFile(file, typeof v === 'string' ? v : JSON.stringify(v))
      assert.deepEqual(
        await readGuardConfig(file),
        { state: 'off', allow: [], allowIp: [] },
        'no file is off',
      )
      await put({ version: 1, guard: true, allow: ['US', 'jp', 'USA', 3, 'JP'] })
      assert.deepEqual(await readGuardConfig(file), { state: 'on', allow: ['US', 'JP'], allowIp: [] })
      await put({ guard: true, allow: ['US'] })
      assert.deepEqual(
        await readGuardConfig(file),
        { state: 'on', allow: ['US'], allowIp: [] },
        'no version reads as 1',
      )
      await put({ version: 1, guard: 'true', allow: ['US'] })
      assert.deepEqual(
        await readGuardConfig(file),
        { state: 'off', allow: ['US'], allowIp: [] },
        'guard must be true',
      )
      await put({ version: 1, guard: true, allow: ['us', 'X'] })
      assert.deepEqual(
        await readGuardConfig(file),
        { state: 'off', allow: [], allowIp: [] },
        'no valid country is off',
      )
      await put({ version: 2, guard: false, allow: [] })
      assert.deepEqual(await readGuardConfig(file), { state: 'newer', version: 2 }, 'newer wins over off')
      await put({ version: '2', guard: true, allow: ['US'] })
      assert.equal(
        (await readGuardConfig(file)).state,
        'unreadable',
        'a non-numeric version cannot be trusted',
      )
      await put('{"guard": true, "allow": ["US"], "secret-looking": ')
      const broken = await readGuardConfig(file)
      assert.deepEqual(broken, { state: 'unreadable', reason: 'the file is not JSON' })
      await put('["US"]')
      assert.equal((await readGuardConfig(file)).state, 'unreadable')
      await rm(file)
      await mkdir(file)
      assert.deepEqual(await readGuardConfig(file), {
        state: 'unreadable',
        reason: 'the file could not be read (EISDIR)',
      })
    })
  })

  it('writes version 1 atomically with private modes and reads it back', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'network-guard', 'config.json')
      await writeGuardConfig(file, { guard: true, allow: ['US', 'JP'] })
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
        version: 1,
        guard: true,
        allow: ['US', 'JP'],
      })
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      assert.equal((await stat(join(dir, 'network-guard'))).mode & 0o777, 0o700)
      assert.deepEqual(await readGuardConfig(file), { state: 'on', allow: ['US', 'JP'], allowIp: [] })
      await writeGuardConfig(file, { guard: false, allow: [] })
      assert.deepEqual(await readGuardConfig(file), { state: 'off', allow: [], allowIp: [] })
      assert.deepEqual(
        (await readdir(join(dir, 'network-guard'))).filter((f) => f !== 'config.json'),
        [],
        'no temp file is left',
      )
    })
  })

  it('refuses an empty list when on, a bad code, a newer file and a symlink', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'config.json')
      await assert.rejects(writeGuardConfig(file, { guard: true, allow: [] }), /no allowed country/)
      await assert.rejects(writeGuardConfig(file, { guard: true, allow: ['us'] }), /two-letter/)
      await assert.rejects(lstat(file), { code: 'ENOENT' })
      await writeFile(file, JSON.stringify({ version: 2, guard: true, allow: ['US'] }))
      await assert.rejects(writeGuardConfig(file, { guard: false, allow: [] }), /newer config/)
      const target = join(dir, 'elsewhere.json')
      await writeFile(target, '{}')
      const link = join(dir, 'link.json')
      await symlink(target, link)
      await assert.rejects(writeFileAtomic(link, 'x'), /symlink/)
      assert.equal(await readFile(target, 'utf8'), '{}')
    })
  })

  it('writes only over the bytes it read: a change made meanwhile is a conflict and stays', async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, 'config.json')
      const missing = await readGuardConfigWithDigest(file)
      assert.deepEqual(missing, { config: { state: 'off', allow: [], allowIp: [] }, digest: null })
      await writeGuardConfig(file, { guard: false, allow: ['JP'] })
      assert.equal(await writeGuardConfig(file, { guard: true, allow: ['US'] }, { expect: null }), 'conflict')
      const read = await readGuardConfigWithDigest(file)
      await writeFile(file, JSON.stringify({ version: 1, guard: false, allow: ['SG'] }))
      assert.equal(
        await writeGuardConfig(file, { guard: true, allow: ['US'] }, { expect: read.digest }),
        'conflict',
      )
      assert.deepEqual(await readGuardConfig(file), { state: 'off', allow: ['SG'], allowIp: [] })
      const fresh = await readGuardConfigWithDigest(file)
      assert.equal(
        await writeGuardConfig(file, { guard: true, allow: ['SG'] }, { expect: fresh.digest }),
        'written',
      )
      assert.deepEqual(await readGuardConfig(file), { state: 'on', allow: ['SG'], allowIp: [] })
    })
  })

  it('writes through a link to its target, keeps keys it does not know and an existing mode', async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, 'dotfiles', 'network-guard.json')
      await mkdir(join(dir, 'dotfiles'))
      await writeFile(
        target,
        JSON.stringify({ note: 'mine', version: 1, guard: false, allow: [], extra: { a: 1 } }),
      )
      await chmod(target, 0o644)
      const link = join(dir, 'config.json')
      await symlink(target, link)
      assert.equal(await writeGuardConfig(link, { guard: true, allow: ['US'] }), 'written')
      assert.ok((await lstat(link)).isSymbolicLink())
      assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), {
        note: 'mine',
        version: 1,
        guard: true,
        allow: ['US'],
        extra: { a: 1 },
      })
      assert.equal((await stat(target)).mode & 0o777, 0o644)
    })
  })

  it('names the variable that marks a session as already decided', () => {
    assert.equal(DECIDED_BY_ENV, 'NETWORK_GUARD_DECIDED_BY')
    assert.equal(decidedByMark(4242), 'sideby:4242')
  })
})

describe('decidedBySideby', () => {
  /** A fake `ps`: rows of pid, parent, command name and arguments. */
  const tree = (rows: [number, number, string, string][]) => async (args: readonly string[]) =>
    args.includes('args=')
      ? rows.map(([pid, , , a]) => `${pid} ${a}`).join('\n')
      : rows.map(([pid, ppid, comm]) => `${pid} ${ppid} ${comm}`).join('\n')
  const env = (pid: number) => ({ [DECIDED_BY_ENV]: decidedByMark(pid) })
  const hook: [number, number, string, string][] = [
    [500, 400, 'node', 'node /plugin/dist/hook.mjs'],
    [400, 300, '/bin/sh', '/bin/sh /plugin/scripts/network-guard.sh'],
  ]

  it('trusts the mark only for the Host sideby started, Claude or Codex', async () => {
    for (const host of ['claude', '/opt/tools/bin/codex']) {
      const ps = tree([
        ...hook,
        [300, 200, host, host],
        [200, 100, 'node', 'node /n/sideby/dist/src/cli/main.js run claude'],
      ])
      assert.equal(await decidedBySideby(env(200), { pid: 500, ps }), true, host)
      assert.equal(await decidedBySideby(env(201), { pid: 500, ps }), false, `${host}, another pid`)
    }
    const nodeHost = tree([
      ...hook,
      [300, 200, 'node', 'node --no-warnings /g/lib/node_modules/@anthropic-ai/claude-code/cli.js'],
      [200, 100, 'node', 'node /n/sideby/dist/src/cli/main.js run claude'],
    ])
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: nodeHost }), true)
  })

  it('looks past the npm launcher that starts the native Host of the same family', async () => {
    const npmCodex = tree([
      ...hook,
      [300, 250, '/g/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex', 'codex'],
      [250, 200, 'node', 'node /g/bin/codex'],
      [200, 100, 'node', 'node /n/sideby/dist/src/cli/main.js run codex'],
    ])
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: npmCodex }), true)
    assert.equal(await decidedBySideby(env(250), { pid: 500, ps: npmCodex }), true)
    assert.equal(await decidedBySideby(env(100), { pid: 500, ps: npmCodex }), false)
    // A Host of another family started straight by the session's Host is a new session, not a launcher.
    const crossFamily = tree([
      ...hook,
      [300, 250, 'codex', 'codex'],
      [250, 200, 'claude', 'claude'],
      [200, 100, 'node', 'node /n/sideby/dist/src/cli/main.js run claude'],
    ])
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: crossFamily }), false)
  })

  it('checks a Host started inside such a session, a session with no Host, and an old or missing mark', async () => {
    const nested = tree([
      ...hook,
      [300, 250, 'claude', 'claude'],
      [250, 240, '/bin/zsh', '/bin/zsh -c claude'],
      [240, 200, 'claude', 'claude'],
      [200, 100, 'node', 'node /n/sideby/dist/src/cli/main.js run claude'],
    ])
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: nested }), false)
    const none = tree([...hook, [300, 200, 'node', 'node /n/sideby/dist/src/cli/main.js run claude']])
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: none }), false)
    const ps = tree([...hook, [300, 200, 'claude', 'claude']])
    assert.equal(await decidedBySideby({}, { pid: 500, ps }), false)
    assert.equal(await decidedBySideby({ [DECIDED_BY_ENV]: 'sideby' }, { pid: 500, ps }), false)
  })

  it('is not decided when the process tree cannot be read or ps runs out of time', async () => {
    const fails = async () => {
      throw new Error('spawn ps ENOENT')
    }
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: fails }), false)
    let budget = 0
    const slow = async (_args: readonly string[], timeoutMs: number) => {
      budget = timeoutMs
      throw new Error('timeout')
    }
    assert.equal(await decidedBySideby(env(200), { pid: 500, ps: slow }), false)
    assert.ok(budget > 0 && budget <= 500)
  })
})

describe('traceTargetFromEnv', () => {
  it('checks a Claude subscription login and skips third-party endpoints and API keys', () => {
    assert.deepEqual(traceTargetFromEnv('claude', {}), { url: TRACE.anthropic })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_BASE_URL: '' }), { url: TRACE.anthropic })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_BASE_URL: 'https://API.anthropic.com/v1' }), {
      url: TRACE.anthropic,
    })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_BASE_URL: 'https://relay.example.com' }), {
      skip: 'third-party',
    })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_BASE_URL: 'not a url' }), {
      skip: 'third-party',
    })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_API_KEY: 'k' }), { skip: 'api-key' })
    assert.deepEqual(traceTargetFromEnv('claude', { ANTHROPIC_AUTH_TOKEN: 't' }), { skip: 'api-key' })
  })
  it('checks a Codex ChatGPT login and skips third-party endpoints and API keys', () => {
    assert.deepEqual(traceTargetFromEnv('codex', {}), { url: TRACE.chatgpt })
    assert.deepEqual(traceTargetFromEnv('codex', { OPENAI_BASE_URL: 'https://api.openai.com/v1' }), {
      url: TRACE.chatgpt,
    })
    assert.deepEqual(
      traceTargetFromEnv('codex', { OPENAI_BASE_URL: 'https://chatgpt.com/backend-api/codex' }),
      {
        url: TRACE.chatgpt,
      },
    )
    assert.deepEqual(traceTargetFromEnv('codex', { OPENAI_BASE_URL: 'https://gw.example.com/v1' }), {
      skip: 'third-party',
    })
    assert.deepEqual(traceTargetFromEnv('codex', { OPENAI_API_KEY: 'k' }), { skip: 'api-key' })
    assert.deepEqual(traceTargetFromEnv('codex', { ANTHROPIC_API_KEY: 'k' }), { url: TRACE.chatgpt })
  })
})

describe('egress entry point stays a leaf', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  const specifiers = (text: string) =>
    [
      ...text.matchAll(/^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/gm),
      ...text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm),
      ...text.matchAll(/\bimport\s*\(\s*['"`]([^'"`]+)['"`]/g),
    ].map((m) => m[1]!)

  it('imports only Node built-ins and ./proxy', async () => {
    const files = (await readdir(src)).filter((f) => /^egress.*\.ts$/.test(f))
    assert.ok(files.length > 0)
    for (const f of files) {
      const found = specifiers(await readFile(join(src, f), 'utf8'))
      assert.ok(found.length > 0, `${f} has imports`)
      for (const s of found) assert.ok(s.startsWith('node:') || s === './proxy.ts', `${f} imports ${s}`)
    }
  })

  it('is not loaded by the offline root entry point', async () => {
    assert.ok(!specifiers(await readFile(join(src, 'index.ts'), 'utf8')).some((s) => s.includes('egress')))
  })
})

describe('README egress example', () => {
  it('shows the guard order in both languages: CI, decidedBySideby, then blocking a newer or unreadable file', async () => {
    for (const name of ['README.md', 'README.zh-CN.md']) {
      const text = await readFile(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8')
      const section = text.slice(text.search(/^## .*network-portal\/egress/m))
      const example = section.slice(
        section.indexOf('```ts'),
        section.indexOf('```', section.indexOf('```ts') + 5),
      )
      for (const needle of ['inCi(env)', 'decidedBySideby(env)', "'newer'", "'unreadable'", 'block('])
        assert.ok(example.includes(needle), `${name} example: ${needle}`)
      assert.ok(section.includes('STALE_MS'), `${name}: tool calls go on up to STALE_MS`)
    }
  })
})
