# StopCue 应用安全审计报告

- **审计对象**：StopCue（Chrome Extension Manifest V3）
- **审计日期**：2026-12-12
- **审计范围**：全量源码、配置文件、CI/CD 工作流与测试套件（共 14 个文件）
- **最终状态**：共发现 8 项安全问题（High × 1、Medium × 6、Low × 1），**已全部完成修复**，并通过全量语法校验与 25 项单元及安全回归测试。

---

## 1. 项目概况

| 项目属性 | 说明 |
| --- | --- |
| 语言与框架 | 原生 JavaScript（ES2020+）、HTML/CSS、Chrome Extension Manifest V3 |
| 运行时 / 测试依赖 | 0 个第三方包（无 `package.json` / lock 文件；测试仅使用 Node.js 内置 `node:test`、`node:assert/strict`、`node:vm` 等模块） |
| CI/CD 外部依赖 | GitHub Actions：`actions/checkout`、`actions/setup-node`（已固定至完整 40 位 Commit SHA 并配置 Dependabot） |
| 密钥与凭据扫描 | 全量正则扫描未发现硬编码 API Key、Token、密码、私钥、Webhook 或数据库连接串；仓库无 `.env` 文件 |

---

## 2. 问题汇总表

| 编号 | 类别 | 严重级别 | 位置 | 问题摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| SEC-01 | 代码 | High | `bridge.js:4-92`、`engine.js:13-14,768-834` | MAIN ↔ ISOLATED 固定事件名通信可被网页脚本伪造与劫持 | 已修复 |
| SEC-02 | 代码 | Medium | `engine.js:15,179-286,768-834` | MAIN 世界未缓存原生内置对象、弱随机 ID、缺少 Promise 拒绝兜底与输入长度上限 | 已修复 |
| SEC-03 | 代码 | Medium | `bridge.js:111-125`、`background.js:4-17` | `chrome.runtime.onMessage` 缺少 `sender.id` 校验与消息类型白名单 | 已修复 |
| SEC-04 | 代码 | Medium | `popup.js:53-55,99,239-288`、`bridge.js:96` | `disabledHosts[host]` 原型链属性碰撞及来自 MAIN 世界的响应字段未校验 | 已修复 |
| SEC-05 | 代码（CI/CD） | Medium | `.github/workflows/test.yml:1-14`、`.github/workflows/release.yml:71-94` | `test.yml` 缺少最小权限声明；`release.yml` 存在内联表达式插值与 `--notes` 参数歧义 | 已修复 |
| SEC-06 | 密钥/配置 | Low | `.gitignore:1-8` | `.gitignore` 未包含 `.env` / `.env.*` 忽略规则 | 已修复 |
| SEC-07 | 代码（扩展权限） | Medium | `manifest.json:29-43` | `content_scripts` 使用 `<all_urls>`，超出 `popup.js`/`background.js` 实际支持的 `http:`/`https:` 范围 | 已修复 |
| SEC-08 | 依赖（CI/CD） | Medium | `.github/workflows/test.yml`、`.github/workflows/release.yml` | GitHub Actions 使用可变标签 `@v4` 未固定 SHA，且 `release.yml` 默认持久化 git 凭据 | 已修复 |

---

## 3. 已修复的问题及具体改动

### SEC-01（High）MAIN ↔ ISOLATED 跨上下文事件通道可被网页脚本伪造与劫持
- **位置**：`bridge.js:4-92`、`engine.js:13-14,768-834`
- **风险与利用条件**：扩展在页面 `MAIN` 世界（`engine.js`）与 `ISOLATED` 世界（`bridge.js`）之间通过硬编码 DOM 事件名 `__stopcue_req__` / `__stopcue_res__` 及递增 `reqId` 通信。任意网页脚本加载后均可主动派发 `__stopcue_req__`（例如发送 `SET_SITE_ENABLED: false` 关闭扩展、清除区间或绕过 `isTrusted` 用户意图窗口），也可伪造 `__stopcue_res__` 在弹窗中展示虚假提示，或伪造 `{ __pending: true }` 导致 `bridge.js` 监听器永久泄漏。
- **修复方案**：
  - 在 `document_start` 引入一次性随机通道握手（`__stopcue_init__` / `__stopcue_ready__` / `__stopcue_ack__`），由 `bridge.js` 生成 128-bit 随机令牌（优先使用 `crypto.getRandomValues`），握手完成后立即移除全部握手监听，后续请求/响应全部使用每帧独立的随机事件名 `__stopcue_req_<token>__` / `__stopcue_res_<token>__`。
  - 双向兼容 `engine.js` 与 `bridge.js` 任意加载顺序，且握手结束后不残留可触发令牌重放的监听器。
  - 在 `bridge.js` 中为异步等待响应增加 15 秒超时清理机制。

### SEC-02（Medium）MAIN 世界全局内置对象未缓存、弱随机 ID 与未捕获 Promise 拒绝
- **位置**：`engine.js:15,179-286,768-834`
- **风险与利用条件**：运行于 `MAIN` 世界的 `engine.js` 直接调用 `JSON.parse`、`JSON.stringify`、`CustomEvent`、`Date.now` 及定时器。恶意页面脚本覆写这些全局方法即可破坏扩展通信或干扰防连播冷却计时；此外 `INSTANCE_ID` 依赖 `Math.random()`，异步命令 `res.then(...)` 缺少 rejection 兜底，且草稿文本无长度限制。
- **修复方案**：
  - 在 `document_start` 入口提前缓存原生 `JSON.parse`、`JSON.stringify`、`CustomEvent`、`document.dispatchEvent/addEventListener/removeEventListener`、`Date.now`、`setTimeout`/`clearTimeout`、`requestAnimationFrame`/`cancelAnimationFrame` 及 `Object.prototype.hasOwnProperty`。
  - 改用 `crypto.getRandomValues` 生成 `INSTANCE_ID`（最小测试环境无 `crypto` 时降级）。
  - 为 `res.then(...)` 补充 rejection 回调，并将 `draft.startText` / `endText` 限制在 32 字符以内。

### SEC-03（Medium）`chrome.runtime.onMessage` 缺少发送方校验与消息类型白名单
- **位置**：`background.js:4-17`、`bridge.js:111-125`
- **风险与利用条件**：两处监听器均未校验 `sender.id === chrome.runtime.id`，且 `bridge.js` 未限制允许转发的 `msg.type`，可将本应仅由 `chrome.storage` 驱动的 `SET_SITE_ENABLED` 透传至 `engine.js`。
- **修复方案**：
  - 在 `background.js` 与 `bridge.js` 中增加 `sender?.id !== chrome?.runtime?.id` 校验。
  - 在 `bridge.js` 中增加显式允许列表 `ALLOWED_RUNTIME_MSG_TYPES`（仅允许 `GET_VIDEO_INFO`、`SAVE_DRAFT`、`SET_RANGE`、`CLEAR_RANGE`）。

### SEC-04（Medium）原型链属性碰撞与 MAIN 世界响应字段未校验
- **位置**：`bridge.js:96`、`popup.js:53-55,99,239-288`
- **风险与利用条件**：使用 `disabledHosts[host]` 直接读取属性，遇到内网或特殊主机名（如 `constructor`、`toString`）时会命中 `Object.prototype` 原型属性导致误判；`popup.js` 直接渲染来自 `MAIN` 世界的 `res.error` 和 `res.draft`。
- **修复方案**：
  - `bridge.js` 与 `popup.js` 均改用 `Object.prototype.hasOwnProperty.call(...)` 判断禁用状态。
  - `popup.js` 增加 `sanitizeErrorText`（校验字符串类型并限制长度 ≤ 120 字符）及草稿字段类型/长度校验（≤ 32 字符）；全部 DOM 输出继续严格使用 `textContent` 与 `.value`，无 XSS 风险。

### SEC-05（Medium）CI/CD 工作流最小权限与脚本插值加固
- **位置**：`.github/workflows/test.yml:1-14`、`.github/workflows/release.yml:71-94`
- **风险与利用条件**：`test.yml` 未显式声明 `permissions`，可能继承仓库默认的高权限 `GITHUB_TOKEN`；`release.yml` 在 shell 脚本中直接内联 `${{ steps.meta.outputs.tag }}`，且 `--notes "$CUSTOM_NOTES"` 在说明以 `-` 开头时存在 CLI 参数解析歧义。
- **修复方案**：
  - `test.yml` 顶层显式声明 `permissions: contents: read`。
  - `release.yml` 将 `steps.meta.outputs.tag` 与 `github.sha` 改为通过 `env:` 传入 shell，并使用 `--notes="$CUSTOM_NOTES"`。

### SEC-06（Low）`.gitignore` 未覆盖 `.env` 敏感文件
- **位置**：`.gitignore:1-8`
- **修复方案**：补充 `.env`、`.env.*` 与 `!.env.example` 规则，防止后续开发误提交敏感环境变量。

### SEC-07（Medium）收窄 `manifest.json` 内容脚本注入范围
- **位置**：`manifest.json:29-43`
- **风险与利用条件**：原配置使用 `matches: ["<all_urls>"]`，在用户开启文件访问时会注入 `file://` 等非网页协议，超出 `popup.js` 与 `background.js` 实际支持的 `http:` / `https:` 范围。
- **修复方案**：将两组 `content_scripts` 的 `matches` 收窄为 `["http://*/*", "https://*/*"]`。

### SEC-08（Medium）固定 GitHub Actions 至完整 Commit SHA、关闭凭据持久化并启用 Dependabot
- **位置**：`.github/workflows/test.yml`、`.github/workflows/release.yml`、`.github/dependabot.yml`
- **风险与利用条件**：引用可变主版本标签（`@v4`）在上游仓库遭劫持时存在供应链投毒风险；`actions/checkout` 默认将 `GITHUB_TOKEN` 写入 `.git/config` 持久化。
- **修复方案**：
  - 将两份工作流中的 Actions 均固定为 40 位完整 Commit SHA：
    - `actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0`
    - `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0`
  - 在 `test.yml` 与 `release.yml` 的 `actions/checkout` 步骤均配置 `persist-credentials: false`。
  - 将 `release.yml` 的远端 tag 存在性校验从 `git ls-remote` 切换为 `gh api "repos/${GITHUB_REPOSITORY}/git/ref/tags/${TAG}"`（通过 `GH_TOKEN` 鉴权，公私仓库通用且不依赖持久化 git 凭据）。
  - 新增 `.github/dependabot.yml`，配置 `github-actions` 生态每周自动分组更新 SHA。

---

## 4. 验证记录

- **新增安全回归测试**：`tests/security.test.js`（5 项用例，验证双向加载顺序握手、伪造旧事件与重放攻击拦截、消息来源与白名单校验、原型属性主机名以及 `background.js` 发送方校验）。
- **验证命令与结果**：
  - `node -e "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8'))"` — 通过
  - `node --check background.js core.js engine.js bridge.js popup.js` — 通过
  - `node --test` — **25 / 25 全部通过**（含原 20 项功能测试 + 新增 5 项安全回归测试）

---

## 5. 剩余风险与后续建议

1. **MAIN 世界固有信任边界**：由于需要拦截 `Element.prototype.attachShadow` 与游离 `new Audio().play()`，`engine.js` 必须运行在 `MAIN` 世界。本次加固已消除跨世界通道伪造与全局内置对象篡改风险，但恶意网页仍可在页面内对单个 `<video>` 实例的 `currentTime`/`duration` 属性 getter 做定制对抗（仅影响该页面自身媒体停止效果，不会影响扩展存储或其他标签页）。
2. **GitHub Actions 运行时演进**：当前已固定 `actions/checkout` 与 `actions/setup-node` 的 `v4.4.0` SHA 并配置了 `.github/dependabot.yml`；后续收到 Dependabot 升级至 Node 24 运行时版本（如 `checkout` v6+/v7+、`setup-node` v6+）的 PR 时，审核 diff 后合并即可平滑过渡。
3. **仓库安全策略**：建议在 GitHub 仓库的 **Settings → Actions → General** 中开启 **Require actions to be pinned to a full-length commit SHA**，从平台层面强制防止未来引入未固定版本的 Action。
