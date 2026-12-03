# dsh-account-hub

**账户中枢**：把「我的 AI 平台账号」这件事收进一个 DSH 插件——账户与密码保险箱、模型账户状态探测（Key 有没有效、余额还有多少、还能用哪些模型）、每天免费额度/Token 领取，以及从浏览器 / Mac 钥匙串 / 手机密码本导入密码。

- 工具名：`account_status`、`account_list`、`account_get`、`account_save`、`account_delete`、`account_reveal`、`account_check`、`account_import`、`account_claims`、`account_console`、`account_export`、`account_logs`
- 控制台：本机小型 HTTP 服务（默认 `127.0.0.1:37521`），带账户表、导入向导、领取任务、审计日志
- 凭据：优先写进 **DSH credentials** 记录；没有该服务时退化为 AES-256-GCM 加密文件（密钥 0600）
- 状态：`plugin-data/dsh-account-hub/state.json`（账户索引/任务/日志，**不含任何密码**）

## 先说边界（这些事插件不做）

| 不做 | 原因 |
|---|---|
| 抓取别人的账号密码、伪造登录页、注入表单、读别人浏览器的密码库 | 这是窃取凭据，不是功能 |
| 把密码上传到任何服务器 | 所有数据留在本机；插件唯一的出网请求是**你配置的**平台接口 |
| 批量注册账号刷免费额度、绕验证码、伪造设备指纹 | 违反平台条款，且属于滥用 |
| 绕过 macOS 钥匙串的系统授权弹窗 | 弹窗必须由你本人点「允许」，插件不提供绕过 |
| 把密码默认交给模型 | `allowAgentReveal` 默认关闭，模型只能看到 `ab•••xy` 这样的遮罩 |

「领取」是**你自己的账号**按**你自己配置的请求**定时调用平台接口；「导入」是你自己的设备上、你自己主动导出的密码文件。

## 功能

### 账户与密码保险箱

- 一个账户 = 平台 + 标签 + 网址 + 用户名 + 密码 + API Key + 2FA 密钥 + 标签 + 备注
- 列表只显示遮罩（`abc••••xy`）与密码强度，明文只能在控制台「复制密码」时出现一瞬
- 支持按平台 / 标签 / 关键词 / 状态筛选；同一「平台 + 用户名」不允许重复
- 删除账户会连带删掉它的密码、API Key 与相关领取任务，并留下审计记录

### 模型账户状态探测

只用**只读 GET**，不会跑推理、不会创建资源：

| 平台 | 探测端点 | 能读到 |
|---|---|---|
| OpenAI | `api.openai.com/v1/models` | Key 是否有效、可用模型数 |
| Anthropic | `api.anthropic.com/v1/models` | Key 是否有效、可用模型数 |
| Google Gemini | `generativelanguage.googleapis.com/v1beta/models` | Key 是否有效、可用模型数 |
| DeepSeek | `api.deepseek.com/user/balance` | 可用状态、人民币余额 |
| Moonshot Kimi | `api.moonshot.cn/v1/users/me/balance` | 可用余额 |
| 智谱 GLM | `open.bigmodel.cn/api/paas/v4/models` | Key 是否有效 |
| 通义千问 | `dashscope.aliyuncs.com/compatible-mode/v1/models` | Key 是否有效 |
| 硅基流动 | `api.siliconflow.cn/v1/user/info` | 余额、账户状态 |
| OpenRouter | `openrouter.ai/api/v1/key` | 已用 / 上限 / 剩余额度、是否免费层 |
| Groq / Mistral / xAI | 各自 `/v1/models` | Key 是否有效 |
| 本地 Ollama | `127.0.0.1:11434/api/tags` | 本地模型数（不需要 Key） |
| 网站登录（无 Key） | 你填的登录网址 | 站点是否可达（**不代表登录态**，插件不猜） |
| 自定义端点 | 你填的 URL + 请求头 | 你自己定义的判断 |

返回会翻译成人话：`401` 密钥无效 / `402` 余额不足 / `403` 无权限 / `429` 被限流（Key 其实有效）/ 网络错误原因。

### 免费额度 / Token 领取

一个领取任务 = 请求模板 + 成功判定 + （可选）token 抽取 + 调度：

- 模板占位符：`{apiKey}` `{token}` `{username}` `{url}` `{accountId}`（拼错的占位符会原样保留，让请求明显失败，而不是静默发空值）；**密码与 TOTP 不提供占位符**，带 `{password}`/`{totp}` 的模板会被直接拒绝
- 成功判定：HTTP 2xx / 某个 JSON 字段等于某值（`code=0`）/ 响应文本包含某句
- token 抽取：填 `data.token` 这类路径，成功后自动写回该账户的 `token` 或 `apiKey` 字段（带可选前缀 `Bearer `）
- 调度：每天 `HH:mm`（按配置时区）/ 每 N 小时（最少 1 小时）/ 仅手动
- 失败会写日志、可弹本机通知，并自动排下一次；每次执行的 HTTP 状态、耗时、判定原因都留在日志里

### 密码本导入

| 来源 | 覆盖范围 | 怎么工作 |
|---|---|---|
| `csv` | Chrome / Edge / **Safari** / **iPhone** / **Android** / Firefox / Bitwarden / 1Password / LastPass / KeePassXC | 你主动导出的 CSV，自动识别列名（含中文表头），预览后再写库 |
| `chromium` | 本机 Chrome / Edge / Brave / Chromium / Vivaldi（**仅 macOS**） | 复制 `Login Data` 副本 → 系统 `sqlite3` 读密文 → 用钥匙串里的 `Safe Storage` 口令解密；会弹一次系统授权 |
| `keychain` | macOS 登录钥匙串 / Safari / iCloud 同步的互联网密码 | 先只 dump 元数据让你勾选，读取时每条弹一次系统授权 |

**手机上的密码**（iPhone / Android）插件读不到——它跑在电脑上。正确做法是用系统自带导出，再走 `csv`：

- iPhone：`设置 → 密码 → 导出全部密码`（iOS 17+）
- Android：`Google 密码管理工具 → 设置 → 导出密码`
- Mac 密码 App：`文件 → 导出全部密码…`
- Safari 单条：也可以在控制台用 `keychain` 来源单独取

导入是显式动作：先在控制台预览（`dryRun`），确认后才写库；相同站点 + 用户名的条目会跳过而不是覆盖，避免把你改过的密码冲掉。

## 安装

### 方式 A：从 tarball 安装（推荐）

```bash
cd /path/to/dsh-account-hub
npm pack            # 生成 dsh-account-hub-0.1.0.tgz（已附带构建好的 tgz 时可直接用）
```

然后在 DSH 的**插件**页安装，或让助手调用：

```text
plugin_manager install_bundle target="file:/绝对路径/dsh-account-hub-0.1.0.tgz"
```

> 不要用 `link:` 软链到 profile 目录之外：当前 DSH 桌面宿主对 profile 外的 `link:` 包不提供 `@deepseek-ai/*` 运行时解析。

### 方式 B：复制到 profile

```bash
cp -R dsh-account-hub "$DSH_HOME/profiles/desktop/node_modules/"
```

再把 `dsh-account-hub` 加进 `$DSH_HOME/profiles/desktop/package.json` 的 `dsh.profile.bundles`。

### 更新

tarball 安装是真实目录，改代码后要重新打包并重装（或移除旧版本后再装）。

## 首次使用

1. 装好后对助手说「打开账户中枢控制台」，或调用 `account_console open=true`。
2. 控制台首页 →「新增账户」填平台 / 网址 / 用户名 / 密码 / API Key；或到「导入」把密码本迁进来。
3. 到「账户」页点「全部探测」，看哪些 Key 还有效、余额还剩多少。
4. 到「领取」页新建任务（先用「立即执行」验证请求和判定写对了，再改成每天自动）。
5. 在「设置」里确认 `allowAgentReveal` 保持关闭——这样密码只在你手上。

## 工具

| 工具 | 作用 |
|---|---|
| `account_status` | 总览：账户数、密码/Key/2FA 数、各状态计数、领取任务与下次执行、控制台地址、明文策略 |
| `account_list` | 列出账户（遮罩），支持关键词 / 平台 / 标签 / 状态筛选 |
| `account_get` | 单个账户详情 + 最近探测结果（不含明文） |
| `account_save` | 新建/更新账户；敏感字段不传 = 不改，传空字符串 = 清空 |
| `account_delete` | 删除账户（需 `confirm=true`） |
| `account_reveal` | 读明文（需 `allowAgentReveal=true`，每次写审计） |
| `account_check` | 探测单个或批量探测（只读请求） |
| `account_import` | `action=scan` 看能导什么；`action=run` 真导入（需 `confirm=true`，支持 `dryRun`） |
| `account_claims` | 领取任务的 list / save / run / toggle / delete |
| `account_console` | 控制台地址、二维码、是否开放局域网，可顺带打开浏览器 |
| `account_export` | 导出账户；含明文需 `allowAgentReveal` + `confirm=true` |
| `account_logs` | 审计（谁读了哪个字段）与运行（探测/领取结果）日志 |

## 安全模型

- **只监听本机**：控制台强制 `127.0.0.1`，不再支持 `host: 0.0.0.0` 的局域网访问
- **令牌**：48 位随机十六进制；`/t/<token>/` 换成 `HttpOnly; SameSite=Strict` Cookie，有效期 8 小时；同一 IP 连续 10 次错误锁 60 秒
- **CSRF**：所有写操作要求 `application/json` + `x-ah-console: 1` 请求头
- **明文出口只有两个**：控制台的 `reveal`（需 `confirm: true`）与 `account_reveal`（需 `allowAgentReveal`）；两者都写 audit 日志（字段、actor、来源 IP）
- **领取任务不携带密码**：模板只能替换 API Key / token；模型保存的任务默认暂停，启用只能在控制台操作，手动执行需要 `confirm: true`
- **外部返回按不可信处理**：探测/领取的响应正文会去掉控制字符、限长后标注「不可信」再交给模型
- **凭据存储**：DSH credentials 记录 `dsh-account-hub/vault`；回退模式用 AES-256-GCM 加密 `secrets.enc`，密钥 `secrets.key` 权限 0600
- **状态文件不含密码**：`state.json` 里只有账户索引、任务、日志
- **无遥测**：唯一出网请求是你配置的平台端点；探测固定为只读 GET
- **SSRF 防护**：拒绝 `169.254.0.0/16`、`100.100.100.200`、`metadata.*` 等云元数据地址，重定向到这些地址也会被拦下
- **控制台不走网络**：强制回环监听，手机无法直接访问，避免凭据经明文 HTTP 传输

## 配置

`$DSH_HOME/profiles/desktop/cordis.patch.yml` 里给 `dsh-account-hub` 行加配置（全部可省略）：

```yaml
- id: dsh-account-hub
  config:
    host: 127.0.0.1        # 固定回环，0.0.0.0 会被忽略并给出警告
    port: 37521            # 端口被占用时自动尝试 +1 … +9
    timeZone: Asia/Shanghai
    notifications: true    # 领取失败/状态异常弹本机通知
    openBrowser: true      # account_console open=true 是否打开浏览器
    claimEnabled: true     # 定时领取总开关（控制台里也能关）
    allowAgentReveal: false # 是否允许模型读明文密码，默认关闭
    maxAccounts: 500
```

控制台里改的设置（`allowAgentReveal`、`notifications`、`claimEnabled`、`autoLockMinutes`）落在 `state.json`，与配置文件是「任一为真即开启」的关系。

## 使用示例

```text
看看我账户中枢里现在有多少个账户，哪些 Key 快没钱了
帮我把硅基流动的主账号加进去，Key 是 sk-xxx，平台选硅基流动
探测一下所有带 API Key 的账户，把余额不足的列出来
新建一个每天 9 点给硅基流动签到的领取任务，成功条件是 code=0，返回里的 data.token 存到 token 字段
打开账户中枢控制台，我要用手机扫码
把 Chrome 里保存的密码导进来，先预览别写库
查一下最近谁读过我的密码（审计日志）
```

## 数据与隐私

- 状态：`$DSH_HOME/plugin-data/dsh-account-hub/state.json`（账户索引、领取任务、日志、控制台令牌；**无密码**）
- 凭据：DSH credentials 记录 `dsh-account-hub/vault`；回退模式 `plugin-data/dsh-account-hub/secrets.enc` + `secrets.key`
- 日志：审计 + 运行日志最多保留 400 条，只记录动作与结果，不记录明文
- 导出：控制台「导出 JSON（含明文）」会二次确认，导出内容由你自己保管

## 已知限制与排错

- **钥匙串弹窗**：macOS 会问「security 想要访问钥匙串中的密钥」，必须点「允许」（想少点几次可选「始终允许」）；点了拒绝就会看到「读取钥匙串里的…失败」。
- **Chrome 解密失败**：新版本 Chrome 在部分平台用 App-Bound 加密（`v20`），本插件明确不处理，请用浏览器「导出密码 CSV」。
- **Windows / Linux 的浏览器密码库**：用 DPAPI / libsecret，本插件不解密，请走 CSV。
- **Safari / iCloud Keychain 批量导出**：插件不绕过 Apple 的导出流程；用密码 App 导出 CSV，或用 `keychain` 来源逐条取。
- **端口冲突**：自动尝试 `+1…+9`；链接以控制台返回的为准。
- **忘记令牌**：看 `plugin-data/dsh-account-hub/state.json` 的 `console.token`；或在控制台「设置 → 轮换访问令牌」换新（旧链接立刻失效）。
- **自动遮挡**：控制台「设置 → 自动遮挡」是界面遮挡（不撤销 Cookie），防的是旁边的人看屏幕。

## 开发与测试

```bash
node --test test/*.test.js
```

118 个用例覆盖：Chromium v10 解密（含域名哈希前缀、错误密钥、v20 拒绝）、CSV 各家格式、时区换算、状态文件损坏恢复、加密文件仓库、账户策略（遮罩/审计/明文门禁）、平台探测（401/429/余额解析/SSRF 拦截）、领取引擎（模板、判定、token 抽取、调度）、钥匙串 dump 解析、导入合并去重、控制台 HTTP（令牌/Cookie/CSRF/confirm/限流/轮换）。

测试不读取任何真实浏览器数据或钥匙串：解密用自己加密的夹具，命令执行用假 `execFile`。

## 第三方

- 二维码生成：[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)（MIT，Kazuhiko Arase），见 `lib/vendor/qrcode.js` 头部版权声明
- 时区换算与系统通知的写法沿用同作者的 [dsh-microsoft-todo](https://github.com/) 插件（MIT），本仓库内独立维护
- 其余代码为本插件原创，MIT License
