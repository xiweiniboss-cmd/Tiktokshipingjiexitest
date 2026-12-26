# 限流存储故障策略

解析必须绑定 `PARSE_DB`，并使用已有的 `rate_counter(k,n,last,exp)` 表。缺少绑定、SQL 错误、2 秒内未完成或缺失可信客户端 IP 均拒绝，返回 HTTP 503 和「服务繁忙，请稍后再试」。不再用 KV 或进程内存替代。达到正常额度/冷却限制仍是 HTTP 429。

生产和预览采用同一故障策略；已有预览禁用付费解析的规则不变。不要为了测试给公开预览连接生产付费凭据。不新增数据库结构或修改环境绑定。配额查询失败也不再从旧 KV 读出虚假的剩余次数。

本地测试需要 Node.js 24+：`node --test test/*.test.mjs`。新增测试使用 `node:sqlite` 执行真实条件 SQL，包括并发和存储故障；不访问真实上游。

## 下载保护

`/api/dl` 的 GET、HEAD、内联播放和 Range 共用下载额度。每个 IPv4 地址或 IPv6 /64 滚动 60 秒最多 60 次，最多同时 4 个请求。复用 `PARSE_DB.rate_counter`，下载键以 `tiktok_media:` 开头，独立于解析配额。超限返回 429，缺少可信 IP 或限流存储不可用返回 503。

每次传输最多 2 GiB，从申请并发名额到读完响应流共用 120 秒，跳转不会重置计时。上游声明超限返回 413，等待响应头超时返回 504。已经开始传输时，超时、实际字节数超限或长度不符会中断响应。结束、取消和失败时释放并发名额，保留频次记录。释放写入失败时名额最迟在申请后 120 秒到期。

## 路由与前端

旧 KV 站群后台已停用。`/dashboard`、`/api/admin/*`、`/api/diag`、`/api/stats-all`、`/api/geo-stats` 和 `/api/parse-history` 返回 410。现有 allfeedback 的在线反馈、解析记录、黑名单和其他站的统计读取继续工作。首页首个配额响应可通过 `?stats=1` 取本站计数，旧版页面仍可访问 `/api/stats`。

静态页面的脚本全部由本站文件和 Cloudflare Turnstile 提供。同步部署 `index.html`、`app.js`、`history.js`、`media-hosts.js` 和 `_headers`，避免旧页面提交缺少 `parse` 用途的令牌。解析下载及每次跳转均核对 HTTPS、域名、端口和凭据。客户端只通过 `X-Device-Id` 发送设备 ID。

## Cloudflare Pages 发布

在项目根目录执行 `node build-pages.mjs`，构建输出目录设为 `dist`。Pages 在根目录单独打包 `functions/` 及其 `lib/` 依赖。静态目录只含前端文件与 `_headers`。
