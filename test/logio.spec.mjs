import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { decode, headerFrameOk, frameEnd, parseLines, readLog } from '../src/store.mjs'
import { decodedChunks, logLines, readHead, countEvents, contentDigest, LogWriter, rewriteLog, LONG, FRAME_CHARS } from '../src/logio.mjs'

const opts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const z = (s) => zlib.zstdCompressSync(Buffer.from(s), opts)
const dir = mkdtempSync(join(tmpdir(), 'dsm-logio-'))
let n = 0
const file = (buf, ext = '.jsonl.zstd') => { const p = join(dir, `s${n++}${ext}`); writeFileSync(p, buf); return p }
const collect = async (it) => { const out = []; for await (const x of it) out.push(x); return out }
const text = async (p) => Buffer.concat(await collect(decodedChunks(p))).toString('utf8')
const H = '{"type":"session","id":"s"}\n'

test('多帧 + skippable 帧：逐帧解完，与整读 decode 一致', async () => {
  const skip = Buffer.alloc(12); skip.writeUInt32LE(0x184d2a50, 0); skip.writeUInt32LE(4, 4)
  const p = file(Buffer.concat([z(H), skip, z('{"type":"a"}\n'), z('{"type":"b"}\n')]))
  assert.equal(await text(p), `${H}{"type":"a"}\n{"type":"b"}\n`)
  assert.equal(await text(p), decode(readFileSync(p)))
})

test('单帧解出很大（走流式解码）：内容完整', async () => {
  const big = `${H}${'{"type":"x","v":"0123456789"}\n'.repeat(400000)}` // ~12MB，超过一次性解码的上限
  const p = file(z(big))
  assert.equal(await contentDigest(p), (await import('node:crypto')).createHash('sha256').update(big).digest('hex'))
  assert.equal(await countEvents(p), 400001)
})

test('帧不完整：报错，不静默截断', async () => {
  const good = z(`${H}{"type":"a"}\n`)
  const p = file(Buffer.concat([z(H), good.subarray(0, good.length - 3)]))
  await assert.rejects(() => text(p), /帧不完整/)
})

test('明文 jsonl 也能读', async () => {
  const p = file(Buffer.from(`${H}{"type":"a"}\n`), '.jsonl')
  assert.deepEqual(await collect(logLines(p)), [H.trim(), '{"type":"a"}'])
  assert.deepEqual(await readHead(p), { header: { type: 'session', id: 's' }, badFrame: false })
})

test('readHead：判断第一帧是否恰好一行头部（与 headerFrameOk 同一口径）', async () => {
  const cases = [
    Buffer.concat([z(H), z('{"type":"a"}\n')]), // 正常
    z(`${H}{"type":"a"}\n`), // 整份一帧
    Buffer.concat([z(`${H}{"type":"a"}\n`), z('{"type":"b"}\n')]), // 第一帧两行
    Buffer.concat([z(H.slice(0, 10)), z(`${H.slice(10)}{"type":"a"}\n`)]), // 头部跨帧
    z(H), // 只有头部
  ]
  for (const buf of cases) {
    const p = file(buf)
    const r = await readHead(p)
    assert.equal(r.header.id, 's')
    assert.equal(r.badFrame, !headerFrameOk(buf))
  }
})

test('logLines：cap 给 LONG、want 跳过整行、raw 给 Buffer、末行没有换行也给出', async () => {
  const long = `{"type":"tool/result","t":"${'y'.repeat(5000)}"}`
  const p = file(Buffer.concat([z(H), z(`${long}\n\n{"type":"a"}\n`), z('{"type":"b"}')]))
  assert.deepEqual(await collect(logLines(p, { cap: 1000 })), [H.trim(), LONG, '', '{"type":"a"}', '{"type":"b"}'])
  assert.deepEqual(await collect(logLines(p, { want: (pre) => !pre.startsWith('{"type":"tool/') })), [H.trim(), '', '{"type":"a"}', '{"type":"b"}'])
  const raw = await collect(logLines(p, { raw: true }))
  assert.ok(Buffer.isBuffer(raw[1]))
  assert.equal(raw[1].toString(), long)
})

test('countEvents 与 parseLines 口径一致：空行、截断尾行不算', async () => {
  const s = `${H}{"type":"a"}\n\n{"type":"b"}\n{"type":"trunc`
  const p = file(Buffer.concat([z(H), z(s.slice(H.length))]))
  assert.equal(await countEvents(p), parseLines(s).length)
})

test('LogWriter：第一帧恰好一行头部，后续帧都在行边界切开，内容逐字节不变', async () => {
  const p = join(dir, 'w.jsonl.zstd')
  const w = new LogWriter(p)
  w.write(H.slice(0, 5)); w.write(H.slice(5)) // 头部分两次写
  const line = `{"type":"x","v":"${'z'.repeat(1000)}"}`
  const count = Math.ceil((FRAME_CHARS * 2.5) / line.length)
  for (let i = 0; i < count; i++) w.line(line)
  w.close()
  const buf = readFileSync(p)
  assert.equal(headerFrameOk(buf), true)
  let o = 0; let frames = 0
  while (o < buf.length) {
    const end = frameEnd(buf, o)
    const plain = zlib.zstdDecompressSync(buf.subarray(o, end)).toString()
    assert.ok(plain.endsWith('\n'), `第 ${frames} 帧不在行边界结束`)
    o = end; frames++
  }
  assert.ok(frames >= 3, `frames=${frames}`)
  assert.equal(readLog(p), H + `${line}\n`.repeat(count))
})

test('rewriteLog：单帧日志改写成 DSH 布局，解码内容逐字节相同', async () => {
  const s = `${H}{"type":"a","t":"中文"}\n{"type":"b"}\n`
  const p = file(z(s))
  assert.equal(headerFrameOk(readFileSync(p)), false)
  const before = await rewriteLog(p, p)
  assert.equal(headerFrameOk(readFileSync(p)), true)
  assert.equal(await contentDigest(p), before)
  assert.equal(readLog(p), s)
})
