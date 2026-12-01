# network-portal

[English](README.md)

面向 Node.js 22 和原生浏览器的零运行时依赖网络诊断库，提供可嵌入宿主的完整中英文 Network 页面。

## 功能

- 用有界只读命令读取 WARP、系统代理、默认 DNS resolver 和默认路由。
  - macOS：`warp-cli status`、`scutil --proxy`、`scutil --dns` 和 `route -n get default`。
  - Linux：`warp-cli status`、`ip route show default` 和 `/etc/resolv.conf` 的 `nameserver` 行。Linux 没有统一的系统代理设置，代理项返回 `error: 'not-applicable'`；进程代理看 `HTTPS_PROXY` / `ALL_PROXY`。
  - 其他平台各项都返回 unavailable。`NetworkDiagnosis.platform`（`'darwin' | 'linux' | 'other'`）标明走的是哪一套。
- 通过 TCP 探测三个常见 loopback 代理端口，以及选中路由的 loopback listener。`HTTPS_PROXY` / `ALL_PROXY` 指向的常见端口会带上 `processProxy` 标记。
- 组合宿主编入的结构化 target 和缓存 Guard facts。
- 选择并脱敏 `HTTPS_PROXY` / `ALL_PROXY` 路由，支持 `NO_PROXY`。
- 生成完整中英文页面，包含加载、空数据、错误状态、AI 实际 prompt 预览和二次核对。

根入口与诊断全程离线，不发在线 trace、不写缓存、不改网络设置，也不读取宿主账号或凭据文件。唯一读取的文件是 Linux 上的 `/etc/resolv.conf`，最多读 32 KiB，只保留 nameserver 地址。TCP listener 可连接不代表代理协议或上游网络可用。单独的 `network-portal/egress` 入口会发 trace 请求并写缓存，只在调用方开启网络检查时运行。

## 安装与构建

```sh
pnpm install
pnpm build
pnpm test
```

运行时依赖为 0。包提供 `network-portal`、轻量 `network-portal/proxy` 和在线 `network-portal/egress` 三个入口；proxy 入口不加载其他包模块或第三方代码，egress 入口只加载 Node 内置模块和 proxy 入口。

## 核心 API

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

宿主负责发现 target 和读取 Guard 缓存，只传 `{ url, guard? }`。根入口不会发现账号或打开缓存。诊断 DTO 只保留 target 的 origin 和有界 Guard 字段，并把错误映射到白名单原因码。测试可通过 `now`、`probe`、`system.platform`、`system.run` 和 `system.readFile` 注入确定性 fake。

根入口导出 `readNetworkSystem`、`diagnoseNetwork`、`probeListener`、`proxyFor`、`redactedProxy`、`routeLabel`、`networkDiagnoseTaskFacts`、`renderNetworkPage` 及 DTO 类型。

## 页面 API 与宿主合同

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

`hostStyles` 可注入可信宿主 CSS；`favicon` 接收 URL 或 data URL。`basePath` 必须为空或 `/panel` 这类同源绝对路径前缀；请求只携带同源凭据并拒绝重定向。包自带通用 fallback 样式和内联地球 favicon，不依赖设计系统或静态资源服务。

浏览器调用以下宿主路由：

- `POST {basePath}/api/network/diagnose`，body 为 `{}`，返回 `NetworkDiagnosis`。
- `POST {basePath}/api/ask/prompt`，body 为固定任务，返回 `{ prompt }`。
- `POST {basePath}/api/ask`，body 为固定任务加 `confirmedPrompt`，返回 `{ opened, command? }`。宿主打开任务前必须重新生成实际 prompt，并要求它与 `confirmedPrompt` 逐字一致。
- 收到 `bad-token` 后调用 `GET {basePath}/api/session`，返回 `{ token }`。

宿主负责身份验证、Host/Origin 检查和 Content Security Policy。页面支持 nonce；启动 JSON 会转义 `<`、`>`、`&` 和 JavaScript 行分隔符，防止 `</script>` 注入。

## 出口检查 API（`network-portal/egress`）

`network-portal/egress` 入口是 Network Guard 的在线检查，sideby 和 `network-guard` hook Plugin 共用。它和根入口不同，会发请求、写文件，只在用户开启网络检查时调用。它只加载 Node 内置模块和 `./proxy`，不加载页面或诊断代码。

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
  process.exit(2) // Claude Code 和 Codex 在 exit 2 时拦下这次提问或工具调用
}
// CI 里不发请求；sideby 启动的会话（它自己的宿主，不是在会话里再启动的）交给 sideby
if (!inCi(env) && !(await decidedBySideby(env))) {
  const file = guardConfigPath(env)
  const config = await readGuardConfig(file)
  const target = traceTargetFromEnv('claude', env)
  if (config.state !== 'off' && 'url' in target) {
    // 更新的格式或读不了的文件判断不出：拦下，并说明文件路径和怎么办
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
// 其余情况：检查关着，或会话用 API key、别的接口
```

- 检查：`verdict` 直连或经 `http://` 代理（自建 `CONNECT` 隧道）请求 `<厂商>/cdn-cgi/trace`，只保留 `loc` 和地址的 SHA-256；每个 URL 加代理设置缓存 60 秒，网卡变化即作废（工具调用在 `STALE_MS` 即 5 分钟内沿用通过的结果，同时由 `background` 刷新）；`userAgent` 透传给请求；会话内判断不出时在 30 秒内按 1、2、4、8 秒重试，仍不行才返回 `unknown`。底层件：`fetchTrace`、`refresh`、`readEntry`、`plan`、`judge`、`cacheKey`、`netPrint`、`parseTrace`、`normalizeIp`、`ipHashOf`、`blockedByIp`、`TIMEOUT_MS`、`RETRY_DELAYS_MS`、`RETRY_BUDGET_MS`、`FRESH_MS`、`STALE_MS`、`PROXY_VARS`、`inCi`。
- 允许的 IP：`allowIp` 不为空时，`verdict` 和 `judge` 要国家通过、且地址的哈希等于列表里某个地址才放行（IPv6 先用 `normalizeIp` 统一写法再比）；列了地址但这次结果没有地址时为 `unknown`，地址不同为 `blocked`，不重试。`blockedByIp` 区分这种拦截和国家拦截。
- 文案：`blockMessage(verdict, allow, { at, zh, proxy?, product?, ref?, settings?, allowIp? })` 生成中文或英文拦截提示；`product` 取 `'sideby'`（默认）或 `'network-guard'`。传了 `allowIp` 时，因地址被拦会说明是 IP 的问题，但不显示任何地址。`prefersChinese(env)` 和 `countryLabel` 负责选语言和地区名。
- 共享配置：`guardConfigPath(env)` 为 `$XDG_CONFIG_HOME/network-guard/config.json`（默认 `~/.config/...`），`guardCacheDir(env)` 为 `$XDG_CACHE_HOME/network-guard`。`readGuardConfig(file)` 返回 `{ state: 'off', allow, allowIp }`（文件不存在、`guard` 不是 `true` 或没有合法两位代码）、`{ state: 'on', allow, allowIp }`、`{ state: 'newer', version }` 或 `{ state: 'unreadable', reason }`。`allowIp` 是文件里可选的允许出口地址列表（为空表示不限）；检查开着时，它不是 IP 地址列表就读成 `unreadable`。`writeGuardConfig(file, { guard, allow, allowIp? }, { expect? })` 原子写入 `version: 1`（新文件 600、新建目录 700，已有文件保留原权限），是链接时写到链接目标，保留它不认识的键；列表为空时拒绝开启，不是 IP 的地址拒绝写入，更新的格式拒绝覆盖。不传 `allowIp` 时保留文件里的列表，传空列表则删掉它。先用 `readGuardConfigWithDigest(file)` 读，再把 `digest` 作为 `expect` 传入：中间文件被改过时返回 `'conflict'`、不写，调用方应重读，而不是覆盖别人的改动。
- 会话：`traceTargetFromEnv('claude' | 'codex', env)` 对订阅登录返回 `{ url }`；`ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` 指向别处或设了 API key 时返回 `{ skip: 'third-party' | 'api-key' }`。它只读环境变量。sideby 每次 Launch 把 `DECIDED_BY_ENV`（`NETWORK_GUARD_DECIDED_BY`）设为 `sideby:<pid>`（`decidedByMark`）。子进程会继承它，所以只用 `decidedBySideby(env)` 判断：hook 往上最近的宿主（`claude`、`codex`，或运行它们的 Node、Bun，最多 6 层，`ps` 读取，总共不超过 500 ms）就是这个 pid 或它的子进程时才为真（这个宿主的父进程是同一家族的宿主时，例如 npm 版 `codex` 用来启动原生程序的 node 启动器，改看这个启动器）；读不到进程树时为假，由检查方自己检查。
- 文件：`writeFileAtomic(path, data, mode?)` 经临时文件写入，拒绝穿过符号链接写。

## CLI

```sh
network-portal diagnose --json
network-portal diagnose
```

独立 CLI 不提供 target。JSON 因此包含 `checkedAt`、`system`、`localProxyCandidates` 和空 `targets` 数组。需要 target 和缓存 Guard facts 时，由宿主调用库 API。

## 许可证

MIT
