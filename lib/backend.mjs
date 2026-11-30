/**
 * lib/backend.mjs —— 两种浏览器后端
 *
 *   attach：连用户自己已经开着的浏览器（需要用户在 edge://inspect 允许远程调试）
 *   owned ：插件自管一个浏览器实例，profile 留在插件数据目录里，登录一次就一直记住
 *
 * 两种最终都是 CDP over WebSocket，给的页面能力一致，只是“谁的浏览器”不同。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { Cdp } from './cdp.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const EDGE_EXES = [
  join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
]
const CHROME_EXES = [
  join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
]

export function findExecutable(browser = 'default') {
  const list = browser === 'chrome' ? CHROME_EXES : browser === 'edge' ? EDGE_EXES : [...EDGE_EXES, ...CHROME_EXES]
  for (const p of list) if (p && existsSync(p)) return p
  return null
}

export function userDataDirOf(browser = 'default') {
  const home = process.env.LOCALAPPDATA || ''
  const dirs = {
    edge: join(home, 'Microsoft', 'Edge', 'User Data'),
    chrome: join(home, 'Google', 'Chrome', 'User Data'),
  }
  if (browser === 'edge' || browser === 'chrome') return dirs[browser]
  // default：谁有 DevToolsActivePort 用谁，都有一点就按 Edge 优先
  return existsSync(join(dirs.edge, 'DevToolsActivePort')) ? dirs.edge : dirs.chrome
}

/** 读 DevToolsActivePort：第一行端口，第二行 /devtools/browser/<guid> */
export function readActivePort(profileDir) {
  try {
    const text = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
    if (/^\d{1,5}$/.test(text[0]) && /^\/devtools\/browser\/[a-z0-9-]+$/i.test(text[1] || '')) {
      return { port: Number(text[0]), wsUrl: `ws://127.0.0.1:${Number(text[0])}${text[1]}` }
    }
  } catch {}
  return null
}

/** 连用户浏览器（attach 模式） */
export async function openAttach(config) {
  const browser = config.browser === 'default'
    ? (existsSync(join(userDataDirOf('edge'), 'DevToolsActivePort')) ? 'edge' : 'chrome')
    : config.browser
  const profileDir = userDataDirOf(browser)
  const active = readActivePort(profileDir)
  if (!active) {
    const err = new Error(`没有找到 ${browser} 的远程调试端口。请先在 ${browser === 'chrome' ? 'chrome' : 'edge'}://inspect/#remote-debugging 打开「允许远程调试」，或改用 owned 模式。`)
    err.code = 'ATTACH_UNAVAILABLE'
    throw err
  }
  const cdp = await Cdp.open(active.wsUrl, config.attachTimeoutMs || 5000).catch((e) => {
    const err = new Error(`attach 连接失败：${e.message}。可能是 DSH 浏览器通道正占着这个调试端口（同一时间只允许一个客户端）；可改用 owned 模式，或先断开 DSH 的浏览器连接。`)
    err.code = 'ATTACH_BUSY'
    throw err
  })
  return { cdp, mode: 'attach', browser, wsUrl: active.wsUrl }
}

/** 打开/复用插件自管浏览器（owned 模式） */
export async function openOwned(config, dataDir, state) {
  const browser = config.browser === 'default' ? 'edge' : config.browser
  const exe = findExecutable(browser)
  if (!exe) throw new Error(`找不到 ${browser} 的可执行文件`)

  const profileDir = join(dataDir, 'browser-profile')
  mkdirSync(profileDir, { recursive: true })

  // 复用：上次的进程还活着、端口文件还在
  if (state.owned?.child?.exitCode === null && state.owned?.wsUrl) {
    const active = readActivePort(profileDir)
    if (active) {
      try {
        const cdp = await Cdp.open(active.wsUrl, config.attachTimeoutMs || 5000)
        state.owned.wsUrl = active.wsUrl
        return { cdp, mode: 'owned', browser, wsUrl: active.wsUrl }
      } catch {
        // 端口是死的，下面重开
      }
    }
  }

  // 旧端口文件清掉，避免读到上一次的
  try { rmSync(join(profileDir, 'DevToolsActivePort'), { force: true }) } catch {}
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    'about:blank',
  ]
  if (config.showOwnedWindow === false) args.unshift('--headless=new')
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false })
  state.owned = { child, wsUrl: null }

  const deadline = Date.now() + (config.launchTimeoutMs || 25000)
  let active = null
  while (Date.now() < deadline) {
    await sleep(300)
    active = readActivePort(profileDir)
    if (active) break
    if (child.exitCode !== null) throw new Error(`浏览器启动后立即退出（code ${child.exitCode}）`)
  }
  if (!active) {
    try { child.kill() } catch {}
    state.owned = null
    throw new Error('等待浏览器调试端口超时；可把 showOwnedWindow 设为 true 看它是不是卡在首次启动引导')
  }
  const cdp = await Cdp.open(active.wsUrl, config.attachTimeoutMs || 5000)
  state.owned.wsUrl = active.wsUrl
  return { cdp, mode: 'owned', browser, wsUrl: active.wsUrl }
}

export function closeOwned(state) {
  const child = state.owned?.child
  state.owned = null
  if (!child) return false
  try { child.kill() } catch {}
  return true
}

export function ownedAlive(state) {
  return state.owned?.child?.exitCode === null
}
