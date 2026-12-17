# 自定义签到

供应商签到由独立服务执行。配置 `checkin` 并为账号填写非空 `cred` 后按 Cron 自动执行。

```mermaid
flowchart LR
    C["checkin 配置"] --> S["独立服务"]
    S --> P["预设"]
    S --> U["上传模块"]
    S --> F["函数体"]
    P --> R["签到结果"]
    U --> R
    F --> R
```

| 方式 | `type` | 说明 |
| --- | --- | --- |
| 预设 | `preset` | 内置站点，见[预设](#预设) |
| 上传模块 | `upload` | 上传 `.js` / `.mjs`，默认导出异步函数 |
| 函数体 | `code` | 直接填写函数体 |

`checkin: false` 关闭签到。密钥池使用池级 `cred`，每池执行一次。示例见 [`examples/checkin.mjs`](../examples/checkin.mjs)。

## 执行与调度

- 服务仅在运行期间检查当前分钟，错过不补，失败不重试。
- 手动启动的独立服务在关闭 Magpie 后继续执行；自动服务随最后一个宿主退出关闭。
- 配置页的“立即签到”使用已保存配置，显示结果、奖励与错误。
- 有未保存草稿、正在保存或执行中时禁止手动签到。
- 多个重叠调用会合并为一次执行。

`checkinCron` 为五段 Cron，默认 `5 0 * * *`：

| 字段 | 范围 |
| --- | --- |
| 分 | 0–59 |
| 时 | 0–23 |
| 日 | 1–31 |
| 月 | 1–12 |
| 周 | 0–7，周日为 0 或 7 |

支持数字、`*`、列表、范围、步长，例如 `*/15`、`1-5/2`。日与周都不以 `*` 开头时任一匹配即可。`5 0,12 * * *` 表示每天 00:05 与 12:05 各执行一次。

## 预设

| 预设 | `preset` | `cred` 填写 |
| --- | --- | --- |
| Xingchi（星驰） | `xingchi` | 网页 refresh token |
| Keyruo | `keyruo` | 网页 refresh token；同级 `telegramAccount` 选已登录账号 |
| iOSAI | `iosai` | 网页 refresh token；同级 `telegramAccount` 选已登录账号 |
| AgentRouter | `agentrouter-account` | JSON `{"username":"…","secret":"…"}` |
| AnyRouter | `anyrouter` | JSON `{"username":"…","secret":"…"}` |
| apikey.casa | `apikey-casa` | 网页 refresh token |
| OmniAI | `omniai` | 网页 refresh token |
| ChatflowsAI | `chatflowsai` | 网页 refresh token |
| OpenMinds | `openminds` | 官网 refresh token（`https://openminds.one`） |
| Zenshi | `zenshi` | `zenshi_session` 网页 Cookie |
| 12ZX | `12zx` | 12zx.net 官网 Cookie |
| Jarvis | `jarvis` | jarvisai.to 网页 refresh token |

```json
"checkin": {
  "type": "preset",
  "preset": "xingchi",
  "timeoutMs": 15000
}
```

- 网页 refresh token 预设首次签到时换取 access token，轮换后的令牌保存在 `stateDir/checkin/`，不回写配置。该目录含明文令牌，请限制访问权限。
- refresh token 失效后，重新登录站点并更新对应账号的 `cred`。
- Zenshi 每次最多开启 20 次免费宝箱，不购买额外机会。
- Jarvis 登录接口受 Turnstile 保护，只使用网页 refresh token 换取 access token 并保存轮换令牌。
- AgentRouter 与 AnyRouter 使用账号口令登录；AnyRouter 固定 `anyrouter.top`。口令明文保存在配置中，请勿提交到版本库。
- OpenMinds、12ZX 与 Jarvis 对首个 Base URL 有域名要求，例如 Jarvis 须为 `https://jarvisai.to`，12ZX 须为 `https://www.12zx.net` 或 `https://api.12zx.net`。

### Keyruo 兑换

```json
{
  "baseURL": "https://keyruo.com/v1",
  "key": { "key": "api-key", "telegramAccount": "personal", "cred": "refresh-token" },
  "checkin": { "type": "preset", "preset": "keyruo", "timeoutMs": 30000 }
}
```

预设核对 `@keyruobot` 的机器人 ID `9043183295`，发送 `/checkin`，只从新回复提取单个兑换码。

### iOSAI 兑换

```json
{
  "baseURL": "https://api.duduplus.cv/v1",
  "key": { "key": "api-key", "telegramAccount": "personal", "cred": "refresh-token" },
  "checkin": { "type": "preset", "preset": "iosai", "timeoutMs": 30000 }
}
```

预设核对 `@iosiosai_bot` 的机器人 ID `9206466789`，发送 `/checkin`，只从新回复提取单个兑换码。

兑换结果不明时不重发，请从机器人对话取码并手动兑换。

## Telegram 账号

Keyruo、iOSAI 和自定义签到可使用个人 Telegram 账号。所有账号共用一套应用凭据，不支持机器人登录。仅配置在 `global`：

```json
{
  "telegramAccounts": {
    "apiId": 12345,
    "apiHash": "0123456789abcdef0123456789abcdef",
    "accounts": ["personal", "work"]
  }
}
```

1. 在 [my.telegram.org](https://my.telegram.org) 创建应用，将 API ID 与 API Hash 填入侧栏「Telegram Accounts」。
2. 添加不重复的账号 ID：小写字母、数字、`_`、`-`，以字母或数字开头。ID 是引用名，不是手机号。
3. 在供应商的单个账号或密钥池外层选择账号。Keyruo / iOSAI 用 `telegramAccount` 引用账号。
4. 点击「扫码登录」，用手机 Telegram 扫码，按需输入两步验证密码。

- 每轮扫码 180 秒，失败后重新扫码。
- 会话以明文私有文件保存在宿主的 `$XDG_STATE_HOME/magpie-autocompact/_telegram/`，默认 `~/.local/state/magpie-autocompact/_telegram/`。
- 迁移机器后重新扫码，勿将会话或密码写入配置。
- 扫码与签到使用服务启动环境中的 `HTTPS_PROXY` / `HTTP_PROXY`，支持 HTTP、HTTPS 和 SOCKS5。修改代理后重启服务及插件。
- 远程明文 HTTP 会暴露配置、二维码与两步验证密码，请仅在可信网络使用并优先启用 HTTPS。

## 自定义代码

上传模块：

```json
"checkin": {
  "type": "upload",
  "source": "export default async function(ctx) { return { outcome: 'inactive' }; }",
  "timeoutMs": 15000
}
```

直接填写函数体：

```json
"checkin": {
  "type": "code",
  "source": "return { outcome: 'inactive', message: '请按站点接口实现签到' };",
  "timeoutMs": 15000
}
```

**代码在独立服务的 Bun 进程内以当前用户权限运行，不是沙箱。** 仅使用自己编写或审查过的代码。

- 模块需默认导出异步函数；不支持相对路径导入，可使用 `node:` 内置模块。
- `timeoutMs` 默认 `15000`，最小 `100`，不支持 `0`。
- 超时取消异步等待、`ctx.fetch` 和 Telegram 操作，无法中断同步死循环。
- `ctx.fetch` 不跟随重定向、不自动重试；使用全局 `fetch` 时请传入 `ctx.signal`。

`ctx` 字段：

| 字段 | 内容 |
| --- | --- |
| `id` / `protocol` | 供应商 ID 和协议类型 |
| `baseURL` / `baseURLs` | 首个 API 地址和全部地址 |
| `key` / `keys` | 首个推理密钥和密钥池 |
| `credential` | 当前账号绑定的 `cred`，省略为 `""` |
| `telegram` | 仅匹配全局账号时提供 |
| `headers` | 固定请求头及首个密钥的认证信息 |
| `signal` | 超时或结束时取消的 `AbortSignal` |
| `fetch` | 发起请求，默认不带认证 |
| `provider` | 供应商描述副本 |
| `refreshToken` | 可选的 `checkin.refreshToken` |
| `solver` | Cloudflare 求解 API，见[Cloudflare 求解器](#cloudflare-求解器) |

`ctx.fetch` 的相对地址基于首个 API 根路径，`/` 开头基于站点根目录。

`ctx.telegram` 只提供以下操作，消息格式为 `{ id, text, out, buttons }`；不会把客户端、授权或回调数据交给脚本。

- `sendMessage(peer, text)` 发送纯文本并返回消息。
- `getMessages(peer, limit = 10)` 从新到旧读取 1–100 条消息。
- `waitForReply(peer, afterId)` 从消息 ID 之后查找第一条非本人消息，等待回复时每秒轮询。
- `clickButton(peer, messageId, text)` 点击唯一精确匹配的回调按钮。

```js
if (!ctx.telegram) return { outcome: "failed", message: "未绑定 Telegram 账号" };
const sent = await ctx.telegram.sendMessage("@example_checkin_bot", "/checkin");
const reply = await ctx.telegram.waitForReply("@example_checkin_bot", sent.id);
return reply.text === "今日签到成功" ? { outcome: "claimed" } : { outcome: "failed" };
```

返回 `{ outcome, credit?, streak?, message?, until? }`：

| 字段 | 说明 |
| --- | --- |
| `outcome` | 必填：`claimed`、`done`、`ineligible`、`inactive`、`captcha`、`failed` |
| `credit` / `streak` | 非负数值：奖励额度与连续天数 |
| `until` | 下次签到时间，RFC 3339 或 epoch 毫秒 |
| `message` | 给用户的提示，不要包含上游正文或凭据 |

### Cloudflare 求解器

`ctx.solver` 通过 [cfsolve](https://github.com/originalFactor/cfsolve) 以纯 HTTP 请求与算法求解 Turnstile 和 `cf_clearance`，不启动浏览器也不需要独立 REST 服务。插件不内置二进制：首次求解时从 GitHub `releases/latest` 下载对应平台发布包，解压到缓存目录（默认 `~/.magpie-autocompact/cfsolve/releases/<tag>/`，包含 `challenge` 与 `profiles/safari-26-ios.json`）并复用，后续求解不再下载；每次求解使用独立临时目录并受并发数限制。

```js
const { token, method } = await ctx.solver.turnstile({
  url: "https://example.com/login",
  sitekey: "0x4AAAAAAA",
  action: "login", // 可选
  cdata: "optional", // 可选
  proxy: "http://user:pass@ip:port", // 可选，覆盖代理配置
  timeoutMs: 60000,
});

const bundle = await ctx.solver.cfClearance({
  url: "https://protected.example/",
  proxy: "http://user:pass@ip:port", // 可选；cf_clearance 绑定出口 IP
  timeoutMs: 60000,
});
const cookie = bundle.cookie; // cf_clearance=...
```

- `turnstile({ url, sitekey, action?, cdata?, proxy?, timeoutMs?, signal? })`：以 `--blank-page --sitekey` 在页面地址上渲染组件并求解，返回 `{ token, method, elapsedTime }`，`method` 为 `"cfsolve"`。未取得 token 或超时时抛出错误。
- `cfClearance({ url, proxy?, timeoutMs?, signal? })`：获取并清除挑战页，返回 `{ clearance, cookies, cookie, userAgent, headers, elapsed, warning, proxy? }`。`clearance` 为 `cf_clearance` Cookie 信息（`domain` 取自目标主机，`secure: true`），`cookies` 仅包含该 Cookie，`cookie` 为可直接发送的 `cf_clearance=...`；`userAgent` 与 `headers` 来自所用指纹配置。未取得 `cf_clearance` 或超时时抛出错误。
- `timeoutMs` 默认 `60000`，范围 `100–600000`。求解借用 `ctx.signal`，签到超时会终止 cfsolve 进程；`checkin.timeoutMs` 须大于预期求解耗时，例如设为 `60000` 或更高（默认 `15000` 通常不足）。
- `cf_clearance` 绑定出口 IP、TLS 指纹与 User-Agent；复用时须保持同一 IP，并匹配指纹配置的 TLS 特征与 `bundle.headers` / `bundle.userAgent`。
- 自动下载支持 GitHub 发布包覆盖的平台：Windows x64（`cfsolve-windows-x86_64.zip`）与 Linux x64（`cfsolve-linux-x86_64.tar.gz`）。其他平台或架构请自行构建 cfsolve（`cargo build --release --bin challenge`），用 `CFSOLVE_BIN` 指定二进制，必要时用 `CFSOLVE_PROFILE` 指定指纹；两者同时指定时完全跳过下载。首次下载需要访问 GitHub，缓存目录可清理后重新下载。环境变量在服务进程首次求解时读取：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `CFSOLVE_BIN` | 自动下载缓存 | 显式指定 `challenge` 可执行文件，跳过二进制下载 |
| `CFSOLVE_PROFILE` | 自动下载缓存 | 显式指定浏览器指纹配置 |
| `CFSOLVE_CACHE_DIR` | `~/.magpie-autocompact/cfsolve` | 下载与缓存目录 |
| `CFSOLVE_TAG` | `latest` | 固定使用指定发布版本（如 `v1.0.0`） |
| `CFSOLVE_THREADS` | `4` | 最大并发求解数（1–16） |
| `CFSOLVE_PROXY` | 关闭 | 启用从代理文件随机选择代理 |
| `CFSOLVE_PROXY_FILE` | 插件根目录 `proxies.txt` | 每行一个代理，支持 URL 或 `host:port:user:pass` |
| `CFSOLVE_DEBUG` | 关闭 | 输出求解调试日志（含下载地址） |

修改环境变量后重启服务。

## 相关

- [README](../README.md)
- [开发文档](development.md)
