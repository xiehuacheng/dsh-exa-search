# @orange/dsh-exa-search

> 这个仓库已并入 [`dsh-plugins`](https://github.com/xiehuacheng/dsh-plugins) monorepo，新位置：[`packages/dsh-exa-search`](https://github.com/xiehuacheng/dsh-plugins/tree/main/packages/dsh-exa-search)。

把 dsh 的网络搜索接到 **Exa 的公开 MCP 端点**。无需 API key、无需充值、不依赖任何模型的搜索能力。

## 安装

```bash
dsh plugin --profile web add 'github:xiehuacheng/dsh-plugins#path:/packages/dsh-exa-search'
```

也可以在 Plugins 页面的 **Add plugin** 里粘贴这个地址。

## 为什么是这个方案

前两代方案都死了，原因值得记下来：

| 方案 | 结局 |
|---|---|
| dsh 自带 `web-search-deepseek` | 端点 `api.deepseek.com/anthropic`，需要可用的 DeepSeek API key；不可用时返回 401 |
| 自建 `opencode-search`（借 OpenCode 的 Go 订阅） | OpenCode 2026-11 停止转发 Anthropic 服务端 `web_search` 工具，6 个模型全部静默不搜 |
| dsh 新版 `deepseek-search-api` | 一次请求一个操作，最干净，但需要 DeepSeek 账户余额；没有余额时返回 402 |

当前方案绕开了「谁来做搜索」这个问题：Exa 的 MCP 服务器**直接返回结果**，不需要模型执行任何工具。

## 工作原理

一次搜索 = 一次 HTTP 请求：

```http
POST https://mcp.exa.ai/mcp
{"jsonrpc":"2.0","id":"...","method":"tools/call",
 "params":{"name":"web_search_exa","arguments":{"query":"...","numResults":8}}}
```

Exa 返回一段打包文本（`Title:` / `URL:` / `Published:` / `Highlights:` 重复出现），
本插件把它解析成 dsh 需要的 `sources[]`。

两个健壮性要点：

1. **按 `Title:` 切分记录，不按 `---`** —— 分隔符也会出现在网页正文里，那样会切碎内容。
2. **解析不出 URL 就抛错，不返回空结果** —— 否则「服务挂了」会伪装成「没搜到」。

传输层同时支持裸 JSON 和 SSE（Exa 两种都可能返回）。

## 配置

`cordis.patch.yml` 落两处：

- `exa-search` — 本插件，注册 id 为 `exa-mcp` 的搜索 provider。
- `web` — 把 `searchProvider` 指向 `exa-mcp`。config 是整体替换，所以 `fetchProvider: http` 要一并重述。

| 字段 | 默认 | 含义 |
|---|---|---|
| `endpoint` | `https://mcp.exa.ai/mcp` | Exa MCP 端点 |
| `toolName` | `web_search_exa` | 执行的 MCP 工具名 |
| `defaultNumResults` | `8` | 调用方没给 `maxResults` 时的结果数 |
| `timeoutMs` | `30000` | 单次请求预算 |
| `maxRetries` | `2` | 瞬时故障后的重试次数（0–5） |
| `apiKeyEnv` | `EXA_API_KEY` | Exa key 的凭据引用；没配就匿名 |
| `apiKey` | 无 | 直接写 key（不推荐，优先用 `apiKeyEnv`） |

## 额度与限制

Exa 官方 README 原文：

> The hosted MCP server works anonymously with rate limits. For higher limits and
> access to Exa Agent, use either OAuth or an API key.

匿名额度来自 Exa MCP 的开源实现（`api/mcp.ts`，基于 IP 的 Upstash 限流）：

| 项目 | 匿名（当前状态） | 免费账号（EXA_API_KEY） |
|---|---|---|
| 速率 | 2 次/秒 | **10 次/秒** |
| 额度 | **50 次/天** | **$10/月 ≈ 2500 次搜索** |
| 日上限 | 有 | 无 |
| 信用卡 | 不需要 | 不需要 |
| 超限表现 | JSON-RPC `-32000` | — |

单价 $4/千次（Lite，最多 10 条结果）。**免费账号每月送 $10 credits，另加一次性 $10 奖励**，
额度每月重置不累积。只有第一个 team 享有免费额度。

### 怎么用上免费账号

1. 注册：**https://dashboard.exa.ai/**（无需信用卡）
2. 建 key：**https://dashboard.exa.ai/api-keys**
3. 把 key 存进 dsh 凭据库（推荐，不会进配置文件）或环境变量：

```bash
export EXA_API_KEY="your-key"
```

插件会自动读取 `EXA_API_KEY` 这个凭据引用并以 `x-api-key` 头发送（不放 URL，避免进日志）。
没配 key 时自动退回匿名模式，不会报错。

客户端支持 OAuth 的话也可以用 `https://mcp.exa.ai/mcp?login`，但那种方式要用
dsh 的 MCP 客户端而非本插件。

### 实测表现

连续 10 次全部成功，每次 1–2 秒。偶发 `ECONNRESET`（换连接时被重置），
由 `maxRetries` 自动吸收，用户看不到失败。

其他已知限制：

- **共享通道**：这是无认证的公共入口，Exa 可能随时调整策略。失效时切回
  `deepseek-search-api`（充值后可用），或换 Parallel 的 `https://search.parallel.ai/mcp`
  （同样匿名无需 key，工具名是 `web_search`）。
- **只有搜索**：抓取仍走 dsh 自带的 `web-fetch-http`。
- **可选增强**：Exa 支持 `?tools=web_search_advanced_exa`（域名/日期过滤）和
  `?dynamicHighlights=true`（跨结果共享高亮预算，省 context），需要时改 `endpoint` 即可。

## 切换后端

三条路都能在 `~/.dsh/profiles/web/cordis.patch.yml` 里一行切换，不需要重装：

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: exa-mcp          # 当前
    # searchProvider: deepseek-search-api   # 需 DeepSeek 余额
    fetchProvider: http
```

## 验证

```bash
node test/search.test.mjs   # 26 项：记录切分、SSE/JSON 解码、缺 URL 必报错、请求构造、429 提示、重试与中断、API key
```

端到端：让 agent 调一次 `web_search`，成功时返回真实 `sources[]`。

## 依赖说明

与 dsh 共用实例的 `@deepseek-ai/dsh-web` 和 `@deepseek-ai/dsh-credentials` 声明为
`peerDependencies`，由运行中的 dsh 提供同一份实例（从 npm 另装一份会让 `instanceof` 判断失效）。
`@deepseek-ai/schemastery` 固定为 `3.18.4`，与运行时 settings 服务使用的版本一致。

