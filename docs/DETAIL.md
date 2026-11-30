# 汐岸·录入（Form Pilot）

把「扫页面 → 认字段 → 填数据 → 回读核对」做成一组 DSH 工具，服务对象是**任意常规网页表单**，不绑定某一个站点。

## 两种浏览器模式（可在插件里切换）

| 模式 | 用什么浏览器 | 登录 | 适合 |
|---|---|---|---|
| `attach` | 你自己已经开着的 Edge/Chrome | 直接用现有登录态 | 已经登录好、只想让插件帮你填 |
| `owned` | 插件自管的一个浏览器实例（profile 在 `~/.dsh/form-pilot/browser-profile`） | 第一次在该窗口里登录一次，之后一直记住 | 不想让插件碰你的日常浏览器；或 DSH 浏览器通道占着调试端口时 |
| `auto`（默认） | 先试 `attach`，不可用/被占用时退到 `owned` | — | 大多数时候不用管 |

> 两种模式最终都是 CDP，页面能力一致。attach 模式需要你在 `edge://inspect/#remote-debugging`（Chrome 是 `chrome://inspect`）里打开「允许远程调试」。

## 工具

- `form_pilot_status` —— 看当前模式、浏览器可用性、owned 是否在跑、数据目录（不连接浏览器，不抢端口）
- `form_pilot_settings` —— 改 mode/browser/showOwnedWindow 等设置（持久化到 `~/.dsh/form-pilot/settings.json`）
- `form_pilot_scan` —— 扫描当前页（或指定 url），返回字段 ref、标签、类型、当前值（敏感格子固定为 `[sensitive]`）；表格里标签会拼成「行首 / 列头」
- `form_pilot_fill` —— 按 `{label, value}` 或 `{key, value}` 填入；**默认 dryRun**：填完读回、再把原值放回去；确认后 `dryRun:false` 才真正写入

## 快速开始

1. 打开目标页面并登录（attach 模式下就是你的浏览器；owned 模式第一次会弹出插件自己的浏览器窗口，请在里面登录）。
2. `form_pilot_scan`（可带 `tab` 或 `url`）看字段标签。
3. `form_pilot_fill`，`values` 用标签匹配，例如：
   ```json
   { "values": [ { "label": "D1左", "value": "41.760" } ], "dryRun": true }
   ```
4. 看返回的 `results`（before/after），确认后同一条改成 `"dryRun": false` 再跑一次。
5. 提交永远由你来点。工具不会点任何提交/删除/支付按钮。

## 安全边界

- 不自动提交、不删数据、不碰支付
- 不写密码框、验证码、文件上传框（扫描会把它们标成 `sensitive`，值固定返回 `[sensitive]`，不读原文）
- 不操作 `edge://`、`chrome://`、`devtools://` 内部页面
- 不跨站抓数据；一次只操作 attach 到的那个页面
- 数据目录本地保存，不上传

## 已知限制（v0）

- 只覆盖常规原生表单/表格/select/textarea/contenteditable；canvas 表格、跨域 iframe、滑块验证码不支持
- 标签匹配是「归一化后的包含/相等」，没有做 LLM 语义映射；字段名差太远时需要先用 `key`（扫描返回的 ref）
- 站点配方（记住某个站怎么填）尚未实现；v0 靠标签匹配 + 每次扫描
- owned 模式第一次启动会打开浏览器窗口；登录态存在插件 profile 里，删掉 `browser-profile` 即清除

## 数据目录

`%USERPROFILE%\.dsh\form-pilot\`

- `settings.json` —— 模式、浏览器、窗口开关
- `browser-profile/` —— owned 模式的浏览器 profile（登录态）
