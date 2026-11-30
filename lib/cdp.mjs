/**
 * lib/cdp.mjs —— 极简 CDP 客户端（只用 Node 内建模块，不依赖 ws 包）
 *
 * 为什么不用全局 WebSocket：DSH 宿主跑在哪个 Node 版本不保证；
 * 这里手写一个最小 WebSocket，行为跟 dsh-computer-use-win 里那份一致：
 * 握手、文本帧、分片、掩码、ping/pong、关闭帧。
 */
import net from 'node:net'
import tls from 'node:tls'
import { randomBytes, createHash } from 'node:crypto'

class Socket {
  static open(url, timeoutMs = 8000) {
    const { protocol, hostname, port, pathname, search, host: hostHeader } = new URL(url)
    const host = hostname === 'localhost' ? '127.0.0.1' : hostname.replace(/^\[|\]$/g, '')
    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString('base64')
      const secure = protocol === 'wss:'
      const options = { host, port: Number(port) || (secure ? 443 : 80) }
      const tcp = secure ? tls.connect({ ...options, servername: net.isIP(host) ? undefined : host }) : net.connect(options)
      const timer = setTimeout(() => { tcp.destroy(); reject(new Error(`连接 ${url} 超时（${timeoutMs}ms）`)) }, timeoutMs)
      const onClose = () => { clearTimeout(timer); reject(new Error(`${url} 在握手完成前关闭`)) }
      tcp.once('close', onClose)
      let head = Buffer.alloc(0)
      const onData = (chunk) => {
        head = Buffer.concat([head, chunk])
        const end = head.indexOf('\r\n\r\n')
        if (end < 0) {
          if (head.length > 65536) { tcp.destroy(); reject(new Error('握手头过大')) }
          return
        }
        tcp.off('data', onData)
        clearTimeout(timer)
        const response = head.subarray(0, end).toString('latin1')
        const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        const headers = new Map(response.split('\r\n').slice(1).map((line) => {
          const i = line.indexOf(':')
          return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]
        }))
        const ok = /^HTTP\/1\.1 101(?: |$)/.test(response.split('\r\n')[0]) &&
          headers.get('sec-websocket-accept') === accept &&
          headers.get('upgrade')?.toLowerCase() === 'websocket'
        if (!ok) { tcp.destroy(); return reject(new Error(`${url} 拒绝了 WebSocket 握手`)) }
        tcp.off('close', onClose)
        resolve(new Socket(tcp, head.subarray(end + 4)))
      }
      tcp.on('data', onData)
      tcp.once('error', (error) => { clearTimeout(timer); reject(new Error(`连不上 ${url}（${error.code ?? error.message}）`)) })
      tcp.write(`GET ${pathname}${search} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
  }

  constructor(tcp, rest) {
    this.tcp = tcp
    this.chunks = []
    this.size = 0
    this.parts = []
    this.onmessage = null
    this.onclose = null
    tcp.on('data', (chunk) => this.receive(chunk))
    tcp.on('close', () => this.onclose?.())
    tcp.on('error', () => {})
    if (rest?.length) this.receive(rest)
  }

  receive(chunk) {
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size >= 2) {
      const head = this.chunks[0]
      let length = head[1] & 0x7f
      let offset = 2
      if (length === 126) { if (head.length < 4) return; length = head.readUInt16BE(2); offset = 4 }
      else if (length === 127) { if (head.length < 10) return; length = Number(head.readBigUInt64BE(2)); offset = 10 }
      const masked = head[1] & 0x80
      if (masked) offset += 4
      if (this.size < offset + length) return
      const all = this.chunks.length === 1 ? head : Buffer.concat(this.chunks)
      let payload = all.subarray(offset, offset + length)
      if (masked) payload = Buffer.from(payload.map((byte, i) => byte ^ all[offset - 4 + (i & 3)]))
      const rest = all.subarray(offset + length)
      this.chunks = rest.length ? [rest] : []
      this.size = rest.length
      const fin = head[0] & 0x80
      const opcode = head[0] & 0x0f
      if (opcode === 8) { this.close(); return }
      if (opcode === 9) { this.frame(10, payload); continue }
      if (opcode === 10) continue
      this.parts.push(payload)
      if (fin) {
        const text = Buffer.concat(this.parts).toString('utf8')
        this.parts = []
        try { this.onmessage?.(text) } catch { /* 监听器自己炸不该拖垮连接 */ }
      }
    }
  }

  frame(opcode, payload) {
    const length = payload.length
    const header = length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | length])
      : length < 65536
        ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 255])
        : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), Buffer.from(BigInt(length).toString(16).padStart(16, '0'), 'hex')])
    const mask = randomBytes(4)
    const body = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i++) body[i] = payload[i] ^ mask[i & 3]
    this.tcp.write(Buffer.concat([header, mask, body]))
  }

  send(text) { this.frame(1, Buffer.from(text, 'utf8')) }

  close() {
    if (this.tcp.destroyed) return
    try { this.frame(8, Buffer.alloc(0)) } catch {}
    this.tcp.destroy()
  }
}

export class Cdp {
  static async open(url, timeoutMs) { return new Cdp(await Socket.open(url, timeoutMs)) }

  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.listeners = new Set()
    this.closed = false
    socket.onmessage = (data) => this.receive(data)
    socket.onclose = () => this.fail(new Error('浏览器关闭了调试连接'))
  }

  receive(data) {
    let message
    try { message = JSON.parse(data) } catch { return }
    if (message.id === undefined) { for (const fn of this.listeners) fn(message); return }
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
    else waiter.resolve(message.result)
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }

  send(method, params = {}, sessionId, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('调试连接已关闭'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时（${timeoutMs}ms）`)) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  fail(error) {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error) }
    this.pending.clear()
    for (const fn of this.listeners) fn({ method: 'Cdp.closed' })
  }

  close() { try { this.socket.close() } catch {} this.fail(new Error('已关闭')) }
}
