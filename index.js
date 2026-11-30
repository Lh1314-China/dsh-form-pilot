/**
 * 汐岸·录入（dsh-form-pilot）
 * ============================================================================
 * 做什么：
 *   把“扫页面 → 认字段 → 填数据 → 回读核对”做成一组 DSH 工具。
 *   两种浏览器模式可在插件里切换：
 *     attach —— 连你已登录的浏览器（Edge/Chrome 远程调试）
 *     owned  —— 插件自管一个浏览器 profile，登录一次一直记住
 *
 * 铁律：
 *   · 永不点提交；fill 默认 dryRun（填完读回、再把原值放回去）
 *   · 不读密码框/验证码/文件框；不跨站抓数据
 *   · 只操作当前 attach 到的那个页面
 *
 * 数据目录：%USERPROFILE%\.dsh\form-pilot（settings.json + owned 的 browser-profile）
 * ============================================================================
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  closeOwned,
  findExecutable,
  openAttach,
  openOwned,
  ownedAlive,
  readActivePort,
  userDataDirOf,
} from './lib/backend.mjs'
import { FILL_JS, SCAN_JS } from './lib/dom.mjs'

export const name = 'form-pilot'
export const inject = ['tools']

const DEFAULTS = Object.freeze({
  mode: 'auto',            // auto / attach / owned
  browser: 'default',      // default / edge / chrome
  showOwnedWindow: true,   // owned 模式要不要显示窗口（第一次登录必须显示）
  attachTimeoutMs: 4000,
  launchTimeoutMs: 25000,
})

const state = { owned: null }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function dataDir() {
  const raw = String(process.env.DSH_FORM_PILOT_DIR || '').trim()
  const dir = raw ? resolve(raw) : join(homedir(), '.dsh', 'form-pilot')
  mkdirSync(dir, { recursive: true })
  return dir
}

function settingsPath() { return join(dataDir(), 'settings.json') }

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(settingsPath(), 'utf8')) } }
  catch { return { ...DEFAULTS } }
}

function saveSettings(patch) {
  const next = { ...loadSettings() }
  for (const key of Object.keys(DEFAULTS)) {
    if (patch && patch[key] !== undefined && patch[key] !== null) next[key] = patch[key]
  }
  if (!['auto', 'attach', 'owned'].includes(next.mode)) next.mode = 'auto'
  if (!['default', 'edge', 'chrome'].includes(next.browser)) next.browser = 'default'
  next.showOwnedWindow = next.showOwnedWindow !== false
  next.attachTimeoutMs = Math.max(1000, Math.min(30000, Number(next.attachTimeoutMs) || 4000))
  next.launchTimeoutMs = Math.max(5000, Math.min(120000, Number(next.launchTimeoutMs) || 25000))
  writeFileSync(settingsPath(), JSON.stringify(next, null, 2), 'utf8')
  return next
}

/** 按当前设置（或本次覆盖）打开浏览器，返回 { cdp, mode, browser } */
async function openBrowser(modeOverride) {
  const settings = loadSettings()
  const mode = modeOverride || settings.mode

  if (mode === 'attach') return openAttach(settings)
  if (mode === 'owned') return openOwned(settings, dataDir(), state)

  // auto：先试用户浏览器，不可用/被占用就退到自管浏览器
  try {
    return await openAttach(settings)
  } catch (error) {
    if (error?.code === 'ATTACH_UNAVAILABLE' || error?.code === 'ATTACH_BUSY') {
      return openOwned(settings, dataDir(), state)
    }
    throw error
  }
}

async function evaluate(cdp, sessionId, expression, timeoutMs = 30000) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  }, sessionId, timeoutMs)
  if (result?.exceptionDetails) {
    const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本抛错'
    throw new Error(text.slice(0, 500))
  }
  return result?.result?.value
}

async function waitReady(cdp, sessionId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(cdp, sessionId, 'document.readyState', 5000)
      if (state === 'complete' || state === 'interactive') return
    } catch { /* 页面还在导航 */ }
    await sleep(300)
  }
  throw new Error('等待页面加载超时')
}

/** 选一个页面并 attach；给了 url 就先导航过去 */
async function attachPage(cdp, { tab, url }) {
  const { targetInfos } = await cdp.send('Target.getTargets')
  const pages = targetInfos.filter((t) => t.type === 'page')
  if (!pages.length) throw new Error('浏览器里没有可用的页面')
  const internal = (u) => /^(devtools|edge|chrome):/.test(u || '')
  let target = null
  if (tab) {
    target = pages.find((t) => (t.title || '').includes(tab) || (t.url || '').includes(tab))
    if (!target) throw new Error(`没找到标题/URL 含「${tab}」的页面`)
  } else {
    target = pages.find((t) => !internal(t.url)) || pages.find((t) => !/^devtools:/.test(t.url)) || pages[0]
  }
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  if (url) {
    if (internal(url)) throw new Error('不操作浏览器内部页面（edge://、chrome://、devtools://）')
    await cdp.send('Page.navigate', { url }, sessionId)
    await waitReady(cdp, sessionId)
  }
  return { sessionId, target }
}

async function scanPage(cdp, sessionId) {
  const data = await evaluate(cdp, sessionId, SCAN_JS)
  if (!data || !Array.isArray(data.fields)) throw new Error('扫描结果为空')
  return data
}

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[（(]/g, '(').replace(/[）)]/g, ')')

/** 把 {key|label, value} 解析成 [{ref, value}] */
function resolveValues(fields, values) {
  const usable = fields.filter((f) => !f.sensitive && !f.disabled)
  const plan = []
  const skipped = []
  for (const item of values || []) {
    if (!item || item.value === undefined || item.value === null) continue
    let field = null
    if (item.key) field = usable.find((f) => String(f.ref) === String(item.key))
    if (!field && item.label) {
      const want = norm(item.label)
      field = usable.find((f) => norm(f.label) === want) ||
        usable.find((f) => norm(f.label).includes(want)) ||
        usable.find((f) => norm(f.name) === want || norm(f.id) === want)
    }
    if (!field) { skipped.push({ label: item.label || item.key || '?', reason: '找不到匹配的字段' }); continue }
    plan.push({ ref: field.ref, value: String(item.value) })
  }
  return { plan, skipped }
}

const TEXT_OUTPUT = Object.freeze({
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: { text: { type: 'string', description: 'JSON 形式的结果' } },
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
})

const TOOLS = [
  {
    name: 'form_pilot_status',
    description:
      '查看汐岸·录入的状态：当前模式（auto/attach/owned）、浏览器是否可用、owned 浏览器是否在跑、数据目录。不会连接浏览器，不会抢 DSH 的调试端口。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: TEXT_OUTPUT,
    async execute() {
      const settings = loadSettings()
      const dir = dataDir()
      const edge = userDataDirOf('edge')
      const chrome = userDataDirOf('chrome')
      const result = {
        settings,
        dataDir: dir,
        edge: {
          installed: Boolean(findExecutable('edge')),
          remoteDebugging: Boolean(readActivePort(edge)),
        },
        chrome: {
          installed: Boolean(findExecutable('chrome')),
          remoteDebugging: Boolean(readActivePort(chrome)),
        },
        owned: {
          running: ownedAlive(state),
          profile: join(dir, 'browser-profile'),
        },
      }
      return { text: JSON.stringify(result, null, 2) }
    },
  },
  {
    name: 'form_pilot_settings',
    description:
      '读写汐岸·录入的设置。mode=auto 先试 attach 再退 owned；attach 连你已登录的浏览器；owned 用插件自管、记住登录的浏览器。只改传入的字段。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['auto', 'attach', 'owned'] },
        browser: { type: 'string', enum: ['default', 'edge', 'chrome'] },
        showOwnedWindow: { type: 'boolean' },
        attachTimeoutMs: { type: 'number' },
        launchTimeoutMs: { type: 'number' },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const settings = saveSettings(args || {})
      return { text: JSON.stringify({ ok: true, settings }, null, 2) }
    },
  },
  {
    name: 'form_pilot_scan',
    description:
      '扫描当前网页的表单：返回每个可填控件的 ref、标签（label/aria/placeholder，表格里拼「行首/列头」）、类型、当前值。只读，不改页面。可传 url 先导航，或 tab 按标题/URL 选页。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: '先打开这个网址（http/https）' },
        tab: { type: 'string', description: '页面标题或 URL 的子串' },
        mode: { type: 'string', enum: ['auto', 'attach', 'owned'] },
        limit: { type: 'number', description: '最多返回多少个字段（默认 200）' },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const settings = loadSettings()
      const browser = await openBrowser(args?.mode)
      try {
        const page = await attachPage(browser.cdp, { tab: args?.tab, url: args?.url })
        const data = await scanPage(browser.cdp, page.sessionId)
        const limit = Math.max(1, Math.min(500, Number(args?.limit) || 200))
        const fields = data.fields.slice(0, limit)
        return {
          text: JSON.stringify({
            mode: browser.mode,
            browser: browser.browser,
            url: data.url,
            title: data.title,
            count: data.fields.length,
            returned: fields.length,
            fields,
          }, null, 2),
        }
      } finally {
        browser.cdp.close()
      }
    },
  },
  {
    name: 'form_pilot_fill',
    description:
      '把数据填进当前页面。values 用 {label, value} 按标签匹配，或 {key, value} 指定扫描结果里的 ref。默认 dryRun=true：填完读回、再把原值放回去；确认无误后再用 dryRun=false 真正写入。永不点提交、不写密码/验证码/文件框。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        values: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: { type: 'string' },
              key: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['value'],
          },
        },
        dryRun: { type: 'boolean', description: '默认 true' },
        url: { type: 'string' },
        tab: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'attach', 'owned'] },
      },
      required: ['values'],
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const values = Array.isArray(args?.values) ? args.values : []
      if (!values.length) throw new Error('values 为空')
      const dryRun = args?.dryRun !== false
      const browser = await openBrowser(args?.mode)
      try {
        const page = await attachPage(browser.cdp, { tab: args?.tab, url: args?.url })
        const scan = await scanPage(browser.cdp, page.sessionId)
        const { plan, skipped } = resolveValues(scan.fields, values)
        if (!plan.length) {
          return {
            text: JSON.stringify({
              mode: browser.mode,
              url: scan.url,
              title: scan.title,
              dryRun,
              filled: 0,
              skipped,
              hint: '一个字段都没匹配上；先调用 form_pilot_scan 看实际标签。',
            }, null, 2),
          }
        }
        const outcome = await evaluate(browser.cdp, page.sessionId, `(${FILL_JS})(${JSON.stringify(plan)}, ${dryRun})`)
        return {
          text: JSON.stringify({
            mode: browser.mode,
            browser: browser.browser,
            url: scan.url,
            title: scan.title,
            dryRun,
            planned: plan.length,
            filled: outcome.results.filter((r) => r.ok).length,
            skipped: skipped.length ? skipped : undefined,
            results: outcome.results,
          }, null, 2),
        }
      } finally {
        browser.cdp.close()
      }
    },
  },
]

export function apply(ctx) {
  try {
    for (const tool of TOOLS) {
      ctx.effect(() => ctx.tools.register(tool), `form-pilot: ${tool.name}`)
    }
    // 插件卸载 / 宿主退出时收掉自管浏览器
    ctx.effect(() => () => { try { closeOwned(state) } catch { /* 收摊 */ } }, 'form-pilot: owned browser')
  } catch (error) {
    try { ctx?.logger?.warn?.(error instanceof Error ? error : new Error(String(error))) } catch {}
  }
}
