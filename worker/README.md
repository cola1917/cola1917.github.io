# 站点聊天 Agent（方案 B：Cloudflare Worker 代理 + 免费档 LLM）

```
浏览器 ChatWidget（Astro，SSE 流式）
   │  POST { messages, locale }
   ▼
Cloudflare Worker（本目录）
   · LLM_API_KEY 只存 Worker secrets，前端永远拿不到
   · Origin 白名单（仅 https://cola1917.github.io）
   · 每 IP 每分钟 10 次限流
   · 消息裁剪（≤16 条、每条 ≤2000 字符）
   │  system prompt = knowledge.md 全量（约 5k token，不做 RAG）
   ▼
免费档 LLM（Gemini Flash 默认 / Groq、GLM-4-Flash 兼容）──SSE──▶ 页面
```

## 部署步骤（需要你的 Cloudflare 账号，全程免费档）

### 1. 拿一个免费档模型 key（三选一）

| 提供商 | 获取 | 配置 |
|---|---|---|
| **Gemini Flash（默认，推荐）** | https://aistudio.google.com/apikey | 无需改配置，`LLM_MODEL=gemini-3.5-flash-lite` |
| **智谱 GLM（备胎，已实测）** | https://console.bigmodel.cn | `LLM_PROVIDER=openai` `LLM_BASE_URL=https://open.bigmodel.cn/api/paas/v4` `LLM_MODEL=glm-4.7-flash`，**并需在请求里加 `thinking:{type:"disabled"}`（当前代码不支持，切换前要加）** |
| **Groq（备胎）** | https://console.groq.com/keys | `LLM_PROVIDER=openai` `LLM_BASE_URL=https://api.groq.com/openai/v1`；注意免费档仅 100 次/天 |

**2026-12 实测（Cloudflare 出站口径，决定性数据）**：

| 链路 | TTFT | 稳定性 |
|---|---|---|
| CF → Gemini flash-lite（当前） | 736–1566 ms，中位 ~800 ms | 4/4 成功 |
| CF → GLM-4.7-flash | 成功那次 11.6 s | **2/3 次 429「访问量过大」** |
| CF → GLM-4-flash | 1.7 s | 通过，但回答有事实磕绊（姓名顺序、开环/闭环写反） |

GLM-4.7-flash 直连质量最好（TTFT 579 ms、事实全对、会主动提示 fit 边界），
但免费档从 CF 数据中心 IP 出站繁忙且慢，故仅作备胎。智谱免费模型：
`glm-4-flash`、`glm-4.7-flash`（均官方免费，后者默认开思考需显式关闭）。

### 2. 部署 Worker

```powershell
cd worker
npm install
npx wrangler login                 # 浏览器授权（免费账号即可）
npx wrangler secret put LLM_API_KEY   # 粘贴上一步的 key
npx wrangler deploy
```

记下输出的 URL，形如 `https://cola1917-site-agent.<你的子域>.workers.dev`。

（可选）改模型时编辑 `wrangler.toml` 的 `[vars]` 后重新 `npx wrangler deploy`；
非敏感项走 vars，key 永远走 secret。

### 3. 配前端

```powershell
cd ../website
# .env（已被 .gitignore 覆盖，不会提交）
Set-Content .env "PUBLIC_CHAT_ENDPOINT=https://cola1917-site-agent.<你的子域>.workers.dev"
npm run build
```

不设置 `PUBLIC_CHAT_ENDPOINT` 时聊天组件渲染为 `hidden`，站点行为与原来完全一致。

### 4. 验证

```powershell
# Worker 路由（无需 key）
Invoke-WebRequest https://<worker-url>/health          # {"ok":true}
# Origin 校验（伪造 Origin 应 403）
curl.exe -X POST https://<worker-url>/chat -H "Origin: https://evil.example" -d '{}'   # origin_not_allowed
# 真实对话（需要 key），应返回 text/event-stream
curl.exe -N -X POST https://<worker-url>/chat -H "Origin: https://cola1917.github.io" -H "Content-Type: application/json" -d '{"messages":[{"role":"user","content":"你好"}],"locale":"zh"}'
```

## 成本与配额

- Cloudflare Workers 免费档：10 万请求/天，流式响应不计内存时长的痛点在免费档可忽略。
- 模型：Gemini Flash / GLM-4-Flash 均有免费档；个人站流量下月成本 ≈ 0 元。
- 限流：内存桶（每个 isolate 独立），10 次/分钟/IP——防蹭够用，不追求强一致。

## 改语料

编辑 `knowledge.md`（纯 Markdown，随 `wrangler deploy` 打包发布）。
结构：Identity → Positioning（方向/证据映射表）→ AD 项目 → 具身项目 →
开源贡献 → 技术栈 → 回答规则。新增项目时**同时更新 Positioning 表**，
这样"我们在招 X"类问题才有证据可引。

## 文件

- `wrangler.toml` — 配置 + md 文本打包规则
- `src/index.ts` — 路由、Origin、限流、SSE 转发（gemini / openai 兼容双 provider）
- `knowledge.md` — 全量语料（system prompt）
- `../website/src/components/ChatWidget.astro` — 聊天 UI（挂 BaseLayout）
- `../website/.env.example` — 前端配置模板
