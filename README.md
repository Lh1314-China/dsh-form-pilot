# 汐岸·录入 · dsh-form-pilot

版本 0.0.1 · MIT · 实验期

把「扫页面 → 认字段 → 填数据 → 回读核对」做成四个工具：**只填不提交**，密码框和验证码不写，默认先演练（填完读回、再把原值放回去）。

## 它能做什么

- **扫**：`form_pilot_scan` 列出当前页所有可见的可填控件——ref、标签（label / aria / placeholder，表格里拼成「行首 / 列头」）、类型、当前值（敏感格子固定为 `[sensitive]`）。只读，不改页面。
- **填**：`form_pilot_fill` 按 `{label, value}` 用标签匹配，或按 `{key, value}` 指定扫描结果里的 ref；默认 `dryRun: true`，先填一遍读回 `before → after`，再把原值放回去；确认无误后用 `dryRun: false` 真正写入。
- **两种浏览器模式**：`attach` 连你自己已经开着的 Edge / Chrome（用现成登录态）；`owned` 是插件自管的浏览器 profile（第一次在里面登录一次，之后记住）；`auto`（默认）先试 attach，不可用或被占用再退 owned。
- **会认控件类型**：input / textarea / select / contenteditable；radio 同组互斥，checkbox 按 `checked` 处理，dryRun 时勾选状态也一起恢复。
- **看得见的跳过**：匹配不上的字段会进 `skipped` 并写明原因（「找不到匹配的字段」），不会静默丢一半数据。

### 工具

| 工具 | 做什么 |
| --- | --- |
| `form_pilot_status` | 看当前模式、Edge / Chrome 是否装了、远程调试端口有没有开着、owned 浏览器在不在跑、数据目录在哪。**不连接浏览器**，不抢调试端口。 |
| `form_pilot_settings` | 改设置并落盘：`mode`（auto / attach / owned）、`browser`（default / edge / chrome）、`showOwnedWindow`、`attachTimeoutMs`（1000–30000）、`launchTimeoutMs`（5000–120000）。只改传入的字段。 |
| `form_pilot_scan` | 扫当前页表单。参数 `url`（先导航）、`tab`（按标题或 URL 子串选页）、`mode`（本次覆盖模式）、`limit`（最多返回多少字段，默认 200，上限 500）。 |
| `form_pilot_fill` | 填数据。参数 `values`（必填，`[{label|key, value}]`）、`dryRun`（默认 true）、`url`、`tab`、`mode`。返回每格的 `before` / `after`。 |

## 装之前要知道

- **实验期，0.0.1**：先把「扫得准不准、填得对不对」在你要用的站点上验一遍，再让它真写。
- **只填不提交**：插件没有任何点提交、点删除、点支付的代码路径；提交永远由你自己点。
- **密码框、验证码、文件框不写入**：`type=password`、`type=file`，以及标签里含 `password` / 验证码 / captcha / otp 的格子会被标 `sensitive`，`form_pilot_fill` 直接跳过，不进 `plan`。
- **⚠️ 判定是按 `type` 与标签文字**：一个写着「密码」但 `type=text` 的自制输入框不会被判成 `sensitive`。自己的站上先 `scan` 一眼，看它有没有被标上。
- **敏感格子的值一律是 `[sensitive]`**：`form_pilot_scan` 不会把密码 / 验证码 / 文件框的当前值读出来——`sensitive: true` 时 `value` 固定返回 `[sensitive]`。这层抹值只保护「别把密钥送进对话」，不影响填写：`form_pilot_fill` 本来就不写这些格子。
- **仅 Windows**：按 `msedge.exe` / `chrome.exe` 的标准安装路径找浏览器，读 `DevToolsActivePort` 定位端口。
- **attach 模式要先开远程调试**：在你的浏览器里打开 `edge://inspect/#remote-debugging`（Chrome 是 `chrome://inspect`）允许远程调试，否则会报「没有找到远程调试端口」并建议改用 owned 模式。
- **一个页面一次只有一个 CDP 客户端**：attach 模式和 DSH 自带的浏览器通道会抢同一份调试连接；抢不到时会退到 owned 模式或直接报错，不会两条都改。
- **标签匹配是「归一化后的相等 / 包含」**，没有语义映射：字段名差太远时，先用 `scan` 拿 ref，再用 `key` 指定。
- **覆盖不到的东西**：canvas 画出来的表格、跨域 iframe、滑块 / 图片验证码都不支持。
- **owned 模式会开浏览器窗口**：登录态存在 `~/.dsh/form-pilot/browser-profile`，删掉这个目录即清除。
- **只在本机操作**：不跨站抓数据，一次只动 attach 到的那个页面；没有上传、没有外发请求。

## 和谁一起用

| 插件 | 为什么 |
| --- | --- |
| `dsh-powang` | 把「某个站的字段标签叫什么、上次怎么填」写成经验卡；下次打开同一类表格先 `powang_recall` 出标签对照，能少一次试错扫描。 |
| `dsh-key-vault` | 表单里有「粘贴 API Key」这类格子时，从侧栏面板一键复制明文再手动粘进去——插件自己不写密码类字段，人工粘贴是唯一路径。 |

## 需要额外装的软件

不需要另外装东西：用你已经有的 **Microsoft Edge** 或 **Google Chrome** 就行（Windows 自带 Edge）。插件只通过本机 CDP 驱动浏览器，不装驱动、不装扩展、不要密钥。

没有装浏览器时，`form_pilot_status` 会直接报 `installed: false`，不会假装能用。

## 安装

### 一键包（Windows，推荐给不熟悉命令行的人）

1. 解压 `dsh-form-pilot-0.0.1.zip`；
2. 双击 `install.cmd`；
3. 想先看它要做什么，就在 PowerShell 里跑 `.\install.ps1 -DryRun`（不会改任何东西）。

脚本会找 `dsh` 命令、校验 SHA256、备份 profile 的 `package.json`，再装进 `desktop` profile。装完**重启 DSH**，四个工具才出现。

### npm

```powershell
dsh plugin --profile desktop add dsh-form-pilot@0.0.1
```

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-form-pilot
```

设置与 owned 浏览器 profile 留在 `~/.dsh/form-pilot/`，要一起清就删掉这个目录（等于退出 owned 模式里登录过的所有站点）。

## 许可

MIT © 2026 Lh1314-China。问题与建议请走 [Issues](https://github.com/Lh1314-China/dsh-form-pilot/issues)。
