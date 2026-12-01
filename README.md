# network-portal

[中文](README.zh-CN.md)

Zero-runtime-dependency network diagnosis and a host-embeddable bilingual Network page for Node.js 22 and native browsers.

## What it does

- Reads WARP, the system proxy, default DNS resolver and default route with bounded, read-only commands.
  - macOS: `warp-cli status`, `scutil --proxy`, `scutil --dns` and `route -n get default`.
  - Linux: `warp-cli status`, `ip route show default` and the `nameserver` lines of `/etc/resolv.conf`. Linux has no single system proxy setting, so the proxy item reports `error: 'not-applicable'`; process proxies come from `HTTPS_PROXY` / `ALL_PROXY`.
  - Other platforms report every item as unavailable. `NetworkDiagnosis.platform` (`'darwin' | 'linux' | 'other'`) says which set ran.
- Probes three common loopback proxy ports and selected loopback proxy listeners over TCP. A common port that `HTTPS_PROXY` / `ALL_PROXY` points at is marked with `processProxy`.
- Combines structured targets with cached Guard facts supplied by the host.
- Selects and redacts `HTTPS_PROXY` / `ALL_PROXY` routes, including `NO_PROXY` handling.
- Renders a complete English and Chinese page with loading, empty and error states, an exact AI prompt preview and second-prompt confirmation.

The root entry point and diagnosis are offline. They send no online trace, write no cache, change no network setting and read no host account or credential files. The only file they read is `/etc/resolv.conf` on Linux, capped at 32 KiB, and only its nameserver addresses are kept. A reachable TCP listener does not prove the proxy protocol or upstream connectivity works. The separate `network-portal/egress` entry point sends trace requests and writes a cache; it runs only when the caller has turned the network check on.

## Install and build

```sh
pnpm install
pnpm build
pnpm test
```

The runtime dependency list is empty. The package exports `network-portal`, the lightweight `network-portal/proxy` entry point and the online `network-portal/egress` entry point. The proxy entry point loads no package modules or third-party code; the egress entry point loads only Node built-ins and the proxy entry point.

## Core API

```ts
import { diagnoseNetwork } from 'network-portal'

const diagnosis = await diagnoseNetwork({
  env: process.env,
  targets: [
    {
      url: 'https://api.example.com/cdn-cgi/trace',
      guard: { status: 'not-checked' },
    },
  ],
})
```

The host owns target discovery and Guard caching. It passes only `{ url, guard? }`; the root entry point never discovers accounts or opens a cache itself. The diagnosis DTO reduces targets to origins, selects only bounded Guard fields and maps errors to an allowlist of reason codes. Use `now`, `probe`, `system.platform`, `system.run` and `system.readFile` to inject deterministic fakes in tests.

The root exports `readNetworkSystem`, `diagnoseNetwork`, `probeListener`, `proxyFor`, `redactedProxy`, `routeLabel`, `networkDiagnoseTaskFacts`, `renderNetworkPage` and their DTO types.

## Page API and host contract

```ts
import { renderNetworkPage } from 'network-portal'

const html = renderNetworkPage({
  basePath: '',
  token: sessionToken,
  tokenHeader: 'x-host-token',
  nonce: cspNonce,
  lang: 'auto',
  chrome: { title: 'Network', header: 'bar' },
  footer: 'Example host',
})
```

`hostStyles` optionally replaces the visual theme with trusted host CSS; `favicon` accepts a URL or data URL. `basePath` must be empty or a same-origin absolute path prefix such as `/panel`; requests use same-origin credentials and reject redirects. The package supplies working generic fallback styles and an inline globe favicon, so neither a design system nor a static asset server is required.

The browser calls these host routes:

- `POST {basePath}/api/network/diagnose` with `{}`, returning `NetworkDiagnosis`.
- `POST {basePath}/api/ask/prompt` with the fixed task body, returning `{ prompt }`.
- `POST {basePath}/api/ask` with the fixed task body plus `confirmedPrompt`, returning `{ opened, command? }`. Before opening a task, the host must regenerate the actual prompt and require an exact match with `confirmedPrompt`.
- `GET {basePath}/api/session` after a `bad-token` response, returning `{ token }`.

The host must provide authentication, Host/Origin checks and a Content Security Policy. The page accepts a nonce and serializes boot JSON with `<`, `>`, `&` and JavaScript line separators escaped, preventing `</script>` injection.

## Egress check API (`network-portal/egress`)

The `network-portal/egress` entry point holds Network Guard's online check, shared by sideby and a `network-guard` hook plugin. Unlike the root entry point it sends requests and writes files, so call it only when the user has turned the check on. It loads only Node built-ins and `./proxy`, never the page or diagnosis code.

```ts
import {
  blockMessage,
  decidedBySideby,
  guardCacheDir,
  guardConfigPath,
  inCi,
  readGuardConfig,
  traceTargetFromEnv,
  verdict,
} from 'network-portal/egress'

const env = process.env
const block = (reason: string) => {
  process.stderr.write(`${reason}\n`)
  process.exit(2) // Claude Code and Codex block a prompt or tool call on exit 2
}
// CI makes no request; a session sideby started (its own Host, not one started inside it) is left to sideby
if (!inCi(env) && !(await decidedBySideby(env))) {
  const file = guardConfigPath(env)
  const config = await readGuardConfig(file)
  const target = traceTargetFromEnv('claude', env)
  if (config.state !== 'off' && 'url' in target) {
    // A newer format or a file that cannot be read cannot tell: block, naming the file and what to do
    if (config.state === 'newer' || config.state === 'unreadable') block(`${file}: ${config.state}`)
    else {
      const v = await verdict({
        url: target.url,
        env,
        allow: config.allow,
        allowIp: config.allowIp,
        dir: guardCacheDir(env),
        moment: 'prompt',
        userAgent: 'my-guard',
      })
      if (v.status !== 'ok') block(blockMessage(v, config.allow, { at: 'prompt', zh: false, product: 'network-guard', allowIp: config.allowIp }))
    }
  }
}
// Otherwise: the check is off, or the session uses an API key or another endpoint
```

- Check: `verdict` asks `<vendor>/cdn-cgi/trace` directly or through an `http://` proxy (it opens the `CONNECT` tunnel itself), keeps only `loc` and a SHA-256 hash of the address, caches each URL and proxy setting for 60 seconds (dropped when the network interfaces change; a tool call goes on with an allowed result up to `STALE_MS`, 5 minutes, while `background` refreshes it), passes `userAgent` to the request, and inside a session asks again after 1, 2, 4 and 8 seconds within 30 seconds before it reports `unknown`. Lower-level pieces: `fetchTrace`, `refresh`, `readEntry`, `plan`, `judge`, `cacheKey`, `netPrint`, `parseTrace`, `normalizeIp`, `ipHashOf`, `blockedByIp`, `TIMEOUT_MS`, `RETRY_DELAYS_MS`, `RETRY_BUDGET_MS`, `FRESH_MS`, `STALE_MS`, `PROXY_VARS`, `inCi`.
- Allowed addresses: with a non-empty `allowIp`, `verdict` and `judge` pass only when the country passes and the address hash matches one of the listed addresses (IPv6 compared in one spelling, `normalizeIp`); an entry with no address while addresses are listed is `unknown`, a different address is `blocked` and is not retried. `blockedByIp` tells such a block from a country one.
- Messages: `blockMessage(verdict, allow, { at, zh, proxy?, product?, ref?, settings?, allowIp? })` gives the Chinese or English block text; `product` is `'sideby'` (default) or `'network-guard'`. With `allowIp` it says when the address, not the country, blocked, without showing any address. `prefersChinese(env)` and `countryLabel` pick the language and names.
- Shared config: `guardConfigPath(env)` is `$XDG_CONFIG_HOME/network-guard/config.json` (default `~/.config/...`) and `guardCacheDir(env)` is `$XDG_CACHE_HOME/network-guard`. `readGuardConfig(file)` returns `{ state: 'off', allow, allowIp }` (no file, `guard` not `true`, or no valid two-letter code), `{ state: 'on', allow, allowIp }`, `{ state: 'newer', version }` or `{ state: 'unreadable', reason }`. `allowIp` is the file's optional list of allowed exit addresses (empty: any); while the check is on, a value that is not a list of IP addresses reads as `unreadable`. `writeGuardConfig(file, { guard, allow, allowIp? }, { expect? })` writes `version: 1` atomically (a new file 600 in a new 700 directory, an existing file keeps its mode), follows a link to its target, keeps keys it does not know, and refuses to turn the check on with an empty list, to write an address that is not an IP, or to downgrade a newer file. Without `allowIp` it keeps the file's list; an empty `allowIp` removes it. Read with `readGuardConfigWithDigest(file)` and pass its `digest` as `expect`: when the file changed in between, the write returns `'conflict'` and changes nothing, so read again rather than overwrite someone else's change.
- Sessions: `traceTargetFromEnv('claude' | 'codex', env)` returns `{ url }` for a subscription login, or `{ skip: 'third-party' | 'api-key' }` when `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` points elsewhere or an API key is set; it reads environment variables only. `DECIDED_BY_ENV` (`NETWORK_GUARD_DECIDED_BY`) is set by sideby to `sideby:<pid>` (`decidedByMark`) at every Launch. Children inherit it, so test it only with `decidedBySideby(env)`: true only when the nearest Host above the hook (`claude`, `codex`, or Node or Bun running one, within 6 parents, read with `ps` in at most 500 ms) is that pid or its child (when that Host's parent is a Host of the same family, such as the npm launcher that starts the native `codex`, the launcher is taken instead); false when the process tree cannot be read, so the guard checks.
- Files: `writeFileAtomic(path, data, mode?)` writes through a temp file and refuses to write through a symlink.

## CLI

```sh
network-portal diagnose --json
network-portal diagnose
```

The standalone CLI supplies no targets. Its JSON therefore contains `checkedAt`, `system`, `localProxyCandidates` and an empty `targets` array. Embed the library when a host needs to add targets and cached Guard facts.

## License

MIT
