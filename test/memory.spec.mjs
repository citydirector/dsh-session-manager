/**
 * 内存回归：造一个解码后几百 MB 的数据目录，在 --max-old-space-size=256 下把每个会扫描 / 读取
 * 会话日志的命令都跑一遍（bin/dsm.mjs 子进程，--home --force --yes）。任何一步把整份日志读进内存
 * 都会 OOM 崩掉。
 *
 *   - session-huge：DSH 真实形态的多帧日志（头部一帧 + 每个事件一帧），每轮带一条 ~1MB 的工具输出，
 *     有循环、有 session/title、没有投影缓存（逼标题走流式回退），末尾两轮只有报错（tail 会截）；
 *   - session-oneframe：整份一帧（头部和内容在同一帧，DSH 会隐藏它），单帧解出来也有几百 MB；
 *   - session-bomb：压缩后 < 64KB、解出来 ~100MB 的「空会话候选」（一行超长用户消息）；
 *   - 两个真正的空会话、一个 v3 旧会话。
 *
 * 规模：DSM_MEMTEST_MB（默认 300，单位是解码后的 MB，huge 与 oneframe 各一份）。
 * 对照旧版本：DSM_BIN=<旧 bin/dsm.mjs> node --test test/memory.spec.mjs（旧版会 OOM，测试失败）。
 */
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildBigHome } from './fixtures/bigdata.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = resolve(process.env.DSM_BIN ?? join(HERE, '..', 'bin', 'dsm.mjs'))
// --import 要 URL：Windows 的 C:\ 绝对路径会被当成 c: 协议
const PROBE = pathToFileURL(join(HERE, 'fixtures', 'memprobe.mjs')).href
const MB = Number(process.env.DSM_MEMTEST_MB ?? 300)
const HEAP = Number(process.env.DSM_MEMTEST_HEAP ?? 256)
let home; let cfg

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'dsm-mem-')); cfg = mkdtempSync(join(tmpdir(), 'dsm-cfg-'))
  await buildBigHome(home, MB)
})

const peaks = []
function dsm(label, args, { code = 0 } = {}) {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${HEAP}`, '--import', PROBE, BIN, '--home', home, '--force', '--yes', ...args], {
    encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: cfg, APPDATA: cfg, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, timeout: 15 * 60 * 1000,
  })
  const out = `${r.stdout}${r.stderr}`
  const m = /\[memprobe\] heapPeakMB=(\d+) rssPeakMB=(\d+)/.exec(r.stderr)
  peaks.push(`${label.padEnd(10)} exit=${r.status ?? r.signal}  heapPeak=${m?.[1] ?? '?'}MB  rssPeak=${m?.[2] ?? '?'}MB`)
  assert.doesNotMatch(out, /heap out of memory|Allocation failed|Invalid string length|Cannot create a string longer/, `${label}: 内存爆了\n${out.slice(-2000)}`)
  assert.equal(r.status, code, `${label}: 退出码 ${r.status}\n${out.slice(-2000)}`)
  return r.stdout
}

test(`在 ${HEAP}MB 堆上限下，每个读会话日志的命令内存都有上限（会话解码后 ~${MB}MB ×2）`, { timeout: 60 * 60 * 1000 }, () => {
  try {
    // 1 列出（标题回退走流式）
    const list = dsm('list', ['list', '--all'])
    assert.match(list, /超大会话/) // huge 没有投影缓存，标题来自日志里的 session/title
    assert.match(list, /被DSH隐藏/) // oneframe 的第一帧不是恰好一行
    assert.match(list, /共 6 个/)
    // 2 升级：列出待升级的 v3 会话；没有 DSH 安装，所以找不到迁移器而退出 1（不是 OOM）
    assert.match(dsm('upgrade', ['upgrade'], { code: 1 }), /还停在旧代际/)
    // 13 修复被 DSH 隐藏的会话（单帧几百 MB，流式重写）
    assert.match(dsm('repair', ['repair']), /✓/)
    assert.doesNotMatch(dsm('list2', ['list', '--all']), /被DSH隐藏/)
    // 3 清理空会话：两个真空会话进回收站，bomb 不算空
    const empty = dsm('empty', ['empty'])
    assert.match(empty, /找到 2 个空会话/)
    assert.doesNotMatch(empty, /bomb/)
    // 4 / 5 / 6 归档、取消归档、已归档列表
    dsm('archive', ['archive', 'session-huge'])
    assert.match(dsm('archived', ['archived']), /已归档 1 个会话/)
    dsm('unarchive', ['unarchive', 'session-huge'])
    // 10 清洗循环（流式检测 + 流式重写 huge）
    const loops = dsm('loops', ['loops'])
    assert.equal(loops.match(/截掉 1 段/g)?.length, 2, loops) // huge 和 oneframe 第 2 轮各有一段循环
    // 12 撤销上次日志修改（流式指纹）
    assert.match(dsm('undo', ['undo']), /已恢复/)
    // 11 修复烂尾：截掉两轮报错 + 离线压缩（huge 每轮 ~1MB 工具输出，上下文远超阈值）
    const tail = dsm('tail', ['tail', 'session-huge'])
    assert.match(tail, /截掉 \d+ 条事件/)
    assert.match(tail, /压缩：较早的 \d+ 轮/)
    // 7 / 8 / 9 回收站
    dsm('trash', ['trash', 'session-oneframe'])
    assert.match(dsm('restore', ['restore', '1']), /已恢复 1 个/)
    dsm('trash2', ['trash', 'session-bomb'])
    assert.match(dsm('purge', ['purge']), /已彻底删除/)
  } finally {
    console.log(`内存峰值（--max-old-space-size=${HEAP}，每份会话解码后 ~${MB}MB）：\n  ${peaks.join('\n  ')}`)
  }
})

test('版本号与 package.json 一致', () => {
  const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  assert.match(readFileSync(BIN, 'utf8'), new RegExp(`VERSION = '${pkg.version.replace(/\./g, '\\.')}'`))
})
