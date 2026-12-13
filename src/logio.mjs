/**
 * 会话日志的流式读写：内存只和「一帧的一小段 + 一行」有关，与会话总大小无关。
 *
 * DSH 的 v4 日志是「头部一帧 + 每次追加一帧」的多帧 zstd；dsm 早期和第三方工具也写过
 * 「头部一帧 + 其余全部一帧」甚至整份一帧的日志，所以单帧也可能解出几百 MB。
 *   - 帧边界：按 RFC 8878 只读帧头和 3 字节块头（定位读，不读块内容），不把压缩文件整读进内存；
 *   - 解码：小帧（压缩后 ≤ 256KB 且解出 ≤ 8MB）一次解完，其余用 createZstdDecompress 流式解；
 *     每个解码器只喂一帧（Node 22 的 zstd 解码器遇到帧尾就结束，不会接着解下一帧）。
 *   - 写：第一帧恰好一行头部（DSH 的 assertZstdHeaderFrame），之后按行边界每约 4MB 切一帧。
 */
import { openSync, readSync, closeSync, fstatSync, createReadStream, writeSync, fsyncSync, renameSync, rmSync } from 'node:fs'
import { pipeline } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { createHash } from 'node:crypto'
import * as zlib from 'node:zlib'

export const ZSTD_MAGIC = 0xfd2fb528
const SMALL_IN = 256 * 1024
const SMALL_OUT = 8 << 20
/** 写日志时每帧大约多少字符（按行边界切）。 */
export const FRAME_CHARS = 4 << 20
/** 头部一行的上限：头部是一行小 JSON，超过就当损坏。 */
export const HEADER_CAP = 4 << 20
/** 超长行的占位：logLines 在 cap 模式下遇到超过 cap 的行，丢掉内容只给这个标记。 */
export const LONG = Symbol('long line')

function needZstd() {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.createZstdDecompress !== 'function') throw new Error('需要 Node 22.15+（内置 zstd）')
}

/** 定位读的小窗口，避免每个块头一次系统调用。 */
class Reader {
  constructor(path) {
    this.fd = openSync(path, 'r'); this.size = fstatSync(this.fd).size
    this.buf = Buffer.alloc(64 * 1024); this.start = 0; this.len = 0
  }
  bytes(pos, n) {
    if (pos < 0 || pos + n > this.size) return undefined
    if (pos < this.start || pos + n > this.start + this.len) {
      this.start = pos; this.len = readSync(this.fd, this.buf, 0, this.buf.length, pos)
    }
    return this.buf.subarray(pos - this.start, pos - this.start + n)
  }
  read(pos, n) { const b = Buffer.alloc(n); readSync(this.fd, b, 0, n, pos); return b }
  close() { try { closeSync(this.fd) } catch { /* 已关 */ } }
}

/** 从 start 开始的 zstd 帧在文件里的结束位置；帧不完整返回 undefined。只读帧头和块头。 */
function frameEndAt(r, start) {
  const h = r.bytes(start, 5)
  if (!h || h.readUInt32LE(0) !== ZSTD_MAGIC) return undefined
  const fhd = h[4]
  const fcsFlag = fhd >> 6; const single = (fhd >> 5) & 1; const checksum = (fhd >> 2) & 1; const dictFlag = fhd & 3
  let o = start + 5 + (single ? 0 : 1) + [0, 1, 2, 4][dictFlag] + [single ? 1 : 0, 2, 4, 8][fcsFlag]
  for (;;) {
    const b = r.bytes(o, 3)
    if (!b) return undefined
    const v = b[0] | (b[1] << 8) | (b[2] << 16)
    const last = v & 1; const type = (v >> 1) & 3; const size = v >>> 3
    o += 3 + (type === 1 ? 1 : size)
    if (last) break
  }
  o += checksum ? 4 : 0
  return o <= r.size ? o : undefined
}

/** 依次给出每个数据帧的 [start, end)；跳过 skippable 帧；不完整或不认识的数据抛错。 */
function* frames(r) {
  let pos = 0
  while (pos < r.size) {
    const m = r.bytes(pos, 4)
    if (!m) throw new Error(`zstd 帧不完整（偏移 ${pos}）`)
    const magic = m.readUInt32LE(0)
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      const s = r.bytes(pos + 4, 4)
      if (!s) throw new Error(`zstd 帧不完整（偏移 ${pos}）`)
      pos += 8 + s.readUInt32LE(0); continue
    }
    const end = frameEndAt(r, pos)
    if (end === undefined) throw new Error(`zstd 帧不完整（偏移 ${pos}）`)
    yield { start: pos, end }
    pos = end
  }
}

export function isZstdFile(path) {
  const r = new Reader(path)
  try { const h = r.bytes(0, 4); return Boolean(h && h.readUInt32LE(0) === ZSTD_MAGIC) } finally { r.close() }
}

/**
 * 逐块给出解码后的字节（Buffer）。onFrame(i) 在第 i 帧开始解码前调用（明文日志不调用）。
 * 提前 break 时会关掉文件和解码流。
 */
export async function* decodedChunks(path, { onFrame } = {}) {
  const r = new Reader(path)
  try {
    const h = r.bytes(0, 4)
    if (!h || h.readUInt32LE(0) !== ZSTD_MAGIC) {
      const s = createReadStream(path, { highWaterMark: 1 << 20 })
      try { for await (const c of s) yield c } finally { s.destroy() }
      return
    }
    needZstd()
    let i = 0
    for (const f of frames(r)) {
      onFrame?.(i++)
      if (f.end - f.start <= SMALL_IN) {
        let out
        try { out = zlib.zstdDecompressSync(r.read(f.start, f.end - f.start), { maxOutputLength: SMALL_OUT }) } catch (e) {
          if (e?.code !== 'ERR_BUFFER_TOO_LARGE') throw e
        }
        if (out) { if (out.length) yield out; continue }
      }
      const src = createReadStream(path, { start: f.start, end: f.end - 1, highWaterMark: 256 * 1024 })
      const dec = zlib.createZstdDecompress()
      pipeline(src, dec, () => { /* 错误由 for await 抛出 */ })
      try { for await (const c of dec) yield c } finally { src.destroy(); dec.destroy() }
    }
  } finally { r.close() }
}

/** want() 看的行首长度。 */
export const PREFIX_CHARS = 512

/**
 * 逐行给出解码内容（不含换行）。按字节切行（UTF-8 里 0x0A 不会出现在多字节字符中间），
 * 只有要交出去的行才转成字符串。内存 ≈ 一块解码数据 + 当前行。
 *   - cap：超过 cap 字节的行不拼出来，给 LONG；
 *   - want(prefix)：行首 PREFIX_CHARS 字节（或整行，若更短）到手时调用，返回 false 的行直接跳过、
 *     不拼出来（也不给 LONG）。用来在扫描时跳过不关心的大事件（如几 MB 的工具输出）；
 *   - raw：交出 Buffer 而不是字符串（原样复制用，省掉解码 / 编码）。
 */
export async function* logLines(path, { cap = Infinity, want, raw = false, onFrame } = {}) {
  let parts = []; let plen = 0
  let mode = 0 // 0 正常拼行；1 超过 cap（到行尾给 LONG）；2 不要（到行尾什么也不给）
  let asked = false
  const drop = (m) => { mode = m; parts = []; plen = 0 }
  const check = (atEnd) => {
    if (mode !== 0) return
    if (want && !asked && (plen >= PREFIX_CHARS || atEnd)) {
      asked = true
      if (!want(Buffer.concat(parts, Math.min(plen, PREFIX_CHARS)).toString('utf8'))) return drop(2)
    }
    if (plen > cap) drop(1)
  }
  const take = () => {
    const b = parts.length === 1 ? parts[0] : Buffer.concat(parts, plen)
    return raw ? b : b.toString('utf8')
  }
  for await (const chunk of decodedChunks(path, { onFrame })) {
    let i = 0
    for (;;) {
      const nl = chunk.indexOf(10, i)
      const end = nl < 0 ? chunk.length : nl
      if (mode === 0 && end > i) { parts.push(chunk.subarray(i, end)); plen += end - i }
      check(nl >= 0)
      if (nl < 0) break
      if (mode === 1) yield LONG
      else if (mode === 0) yield take()
      parts = []; plen = 0; mode = 0; asked = false
      i = nl + 1
    }
  }
  if (plen || mode === 1) {
    check(true)
    if (mode === 1) yield LONG
    else if (mode === 0 && plen) yield take()
  }
}

/** 逐个给出能解析的事件 { e, line, index }（index 是事件序号，与 parseLines 的下标一致）。 */
export async function* logEvents(path) {
  let index = 0
  for await (const line of logLines(path)) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue } // 截断的尾行忽略（与 parseLines 一致）
    yield { e, line, index: index++ }
  }
}

/**
 * 只读头部：第一行（第一帧）。返回 { header, badFrame }。
 * badFrame：第一帧不是「恰好一行」（DSH 会把这种会话当损坏、从列表里静默隐藏）。
 * 读到能判断为止：第一帧里看到换行之后还有内容，或第一帧结束。
 */
export async function readHead(path) {
  let frame = -1; let len0 = 0; let nl0 = -1; let decided = false; let bad = false
  const firstOk = () => len0 > 0 && nl0 === len0 - 1
  const onFrame = (i) => { frame = i; if (i === 1 && !decided) { decided = true; bad = !firstOk() } }
  const sd = new StringDecoder('utf8'); let acc = ''; let line
  for await (const chunk of decodedChunks(path, { onFrame })) {
    if (frame === 0) {
      if (nl0 < 0) { const k = chunk.indexOf(10); if (k >= 0) nl0 = len0 + k }
      len0 += chunk.length
      if (nl0 >= 0 && len0 > nl0 + 1) { decided = true; bad = true }
    }
    if (line === undefined) {
      const s = sd.write(chunk); const k = s.indexOf('\n')
      if (k >= 0) line = acc + s.slice(0, k)
      else { acc += s; if (acc.length > HEADER_CAP) throw new Error('头部过长') }
    }
    if (line !== undefined && (frame === -1 || decided)) break
  }
  if (frame >= 0 && !decided) bad = !firstOk() // 整份只有一帧
  if (line === undefined) line = acc + sd.end()
  if (!line.trim()) throw new Error('日志是空的')
  return { header: JSON.parse(line), badFrame: frame >= 0 && bad }
}

/** 超过这个长度的行不再解析，直接算一条事件（截断只会发生在最后一行，而最后一行要解析）。 */
const COUNT_PARSE_CAP = 1 << 20
/**
 * 事件数（与 parseLines(readLog()).length 一致：空行和解析不了的行不算）。
 * 超长行（> 1MB）不拼出来、不解析，按一条完整事件算；内存 ≤ 约 1MB。
 */
export async function countEvents(path) {
  let n = 0
  for await (const line of logLines(path, { cap: COUNT_PARSE_CAP })) if (isEvent(line)) n++
  return n
}
/** countEvents 的单行口径：LONG 或超长行算一条；空行不算；短行能解析才算。 */
export function isEvent(line) {
  if (line === LONG || line.length > COUNT_PARSE_CAP) return true
  const s = typeof line === 'string' ? line : line.toString('utf8')
  if (!s.trim()) return false
  try { JSON.parse(s); return true } catch { return false }
}

/** 解码内容的 sha256（流式），用于「内容不变」自检。 */
export async function contentDigest(path) {
  const h = createHash('sha256')
  for await (const c of decodedChunks(path)) h.update(c)
  return h.digest('hex')
}

/** 文件字节的 sha256 与大小（流式）。 */
export async function fileDigest(path) {
  const h = createHash('sha256'); let size = 0
  const s = createReadStream(path, { highWaterMark: 1 << 20 })
  for await (const c of s) { h.update(c); size += c.length }
  return { sha256: h.digest('hex'), size }
}

/**
 * 流式写日志到 <path>.dsm-tmp，close() 时原子改名。压缩格式与 encodeLog 同一口径：
 * 第一帧恰好一行头部（没有换行时补一个），其余内容按行边界每约 FRAME_CHARS 字节切一帧。
 * write() 收 Buffer 或字符串。
 */
const NL = Buffer.from('\n')
export class LogWriter {
  constructor(path) {
    this.path = path; this.tmp = `${path}.dsm-tmp`
    this.z = /\.zstd$/i.test(path)
    if (this.z) needZstd()
    this.fd = openSync(this.tmp, 'w')
    this.head = this.z ? [] : null
    this.batch = []; this.batchLen = 0
    this.opts = this.z ? { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } } : undefined
  }
  frame(buf) { writeSync(this.fd, zlib.zstdCompressSync(buf, this.opts)) }
  write(t) {
    if (typeof t === 'string') t = Buffer.from(t, 'utf8')
    if (!t.length) return
    if (!this.z) { writeSync(this.fd, t); return }
    if (this.head !== null) {
      const nl = t.indexOf(10)
      if (nl < 0) { this.head.push(Buffer.from(t)); return }
      this.frame(Buffer.concat([...this.head, t.subarray(0, nl + 1)])); this.head = null
      t = t.subarray(nl + 1)
      if (!t.length) return
    }
    this.batch.push(t); this.batchLen += t.length
    if (this.batchLen >= FRAME_CHARS) this.flush(false)
  }
  line(s) { this.write(s); this.write(NL) }
  flush(all) {
    if (!this.batchLen) return
    const b = Buffer.concat(this.batch, this.batchLen)
    const k = all ? b.length : b.lastIndexOf(10) + 1
    if (k > 0) this.frame(b.subarray(0, k))
    const rest = b.subarray(k)
    this.batch = rest.length ? [Buffer.from(rest)] : []; this.batchLen = rest.length
  }
  close() {
    if (this.z) {
      if (this.head !== null && this.head.length) { this.frame(Buffer.concat([...this.head, NL])); this.head = null }
      this.flush(true)
    }
    fsyncSync(this.fd); closeSync(this.fd); this.fd = undefined
    renameSync(this.tmp, this.path)
  }
  abort() {
    if (this.fd !== undefined) { try { closeSync(this.fd) } catch { /* 已关 */ } }
    rmSync(this.tmp, { force: true })
  }
}

/** 把 src 的解码内容原样（逐字节）写成 DSH 帧布局到 path（可与 src 相同）。返回写前内容摘要。 */
export async function rewriteLog(src, path) {
  const w = new LogWriter(path)
  const h = createHash('sha256')
  try {
    for await (const c of decodedChunks(src)) { h.update(c); w.write(c) }
    w.close()
  } catch (e) { w.abort(); throw e }
  return h.digest('hex')
}
