#!/usr/bin/env node
/**
 * 打包后的冒烟测试（CI 在 Windows 上跑）：node scripts/smoke-exe.mjs dist/dsm.exe
 * 造一个临时数据目录，用 exe 跑 list / empty / restore，并验证「DSH 在跑就拒绝」。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import * as zlib from 'node:zlib'
import assert from 'node:assert/strict'
import { buildBigHome } from '../test/fixtures/bigdata.mjs'

const exe = resolve(process.argv[2] ?? 'dist/dsm.exe')
const root = mkdtempSync(join(tmpdir(), 'dsm-smoke-'))
const home = join(root, 'data')
mkdirSync(join(home, 'storages'), { recursive: true })

const frame = (lines) => zlib.zstdCompressSync(Buffer.from(lines.map((l) => `${JSON.stringify(l)}\n`).join('')))
function addSession(id, events) {
  const dir = join(home, 'sessions', '--w-proj--', id)
  mkdirSync(dir, { recursive: true })
  const h = { type: 'session', version: 4, id, createdAt: 1, cwd: '/w/proj', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([frame([h]), frame(events)]))
}
const seed = [{ type: 'permission/preset', seq: 0, time: 1, data: {} }, { type: 'sandbox/mode', seq: 1, time: 1, data: {} }]
addSession('session-empty', seed)
addSession('session-chat', [...seed,
  { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: 'hi' }] } }])

const dsm = (...args) => {
  const r = spawnSync(exe, ['--home', home, ...args], { encoding: 'utf8', timeout: 120000 })
  const out = `${r.stdout}${r.stderr}`
  console.log(`$ dsm ${args.join(' ')}  (退出码 ${r.status})\n${out}`)
  return { code: r.status, out }
}
const trashCount = () => (existsSync(join(home, '.dsm', 'trash')) ? readdirSync(join(home, '.dsm', 'trash')).length : 0)

assert.match(dsm('--help').out, /交互菜单/)
const l = dsm('list')
assert.equal(l.code, 0); assert.match(l.out, /共 2 个/)

// 假装 DSH 在跑：同目录下一个叫 DeepSeek Harness.exe 的进程
const fake = join(root, process.platform === 'win32' ? 'DeepSeek Harness.exe' : 'DeepSeek Harness')
copyFileSync(process.execPath, fake)
const child = spawn(fake, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
await new Promise((r) => setTimeout(r, 1500))
const blocked = dsm('empty', '--yes')
child.kill()
assert.equal(blocked.code, 1); assert.match(blocked.out, /还在运行/); assert.equal(trashCount(), 0)
await new Promise((r) => setTimeout(r, 1500))

const e = dsm('empty', '--yes')
assert.equal(e.code, 0); assert.match(e.out, /已移入回收站：1 个/)
assert.match(dsm('list').out, /共 1 个/)
const r = dsm('restore', '1', '--yes')
assert.equal(r.code, 0); assert.match(r.out, /已恢复 1 个/)
assert.match(dsm('list').out, /共 2 个/)
// Windows：装在任意名字的目录、dsm.exe 不在安装目录里，也要能找到（扫盘 + 快捷方式）
if (process.platform === 'win32') {
  const install = (base) => {
    const s = join(base, 'data', 'sessions', '--w-proj--', 'session-0123abcd-0000-0000-0000-000000000000')
    mkdirSync(s, { recursive: true }); writeFileSync(join(s, 'session.v4.jsonl.zstd'), '')
    writeFileSync(join(base, 'DeepSeek Harness.exe'), '')
    return join(base, 'data')
  }
  const drive = existsSync('D:\\') ? 'D:\\' : 'C:\\'
  const viaScan = install(join(drive, 'dsm-smoke', '奇怪 名字'))
  // AppData 不在扫盘范围里，只能靠快捷方式找到
  const viaLnk = install(join(process.env.LOCALAPPDATA, 'dsm-smoke-lnk', 'Some App'))
  const lnk = join(process.env.USERPROFILE, 'Desktop', 'DeepSeek Harness smoke.lnk')
  mkdirSync(dirname(lnk), { recursive: true })
  spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}'); $s.TargetPath='${join(viaLnk, '..', 'DeepSeek Harness.exe')}'; $s.Save()`], { stdio: 'inherit' })
  const r = spawnSync(exe, ['list'], { encoding: 'utf8', timeout: 120000, cwd: root, env: { ...process.env, APPDATA: join(root, 'appdata') } })
  const out = `${r.stdout}${r.stderr}`
  console.log(`$ dsm list（不带 --home）  (退出码 ${r.status})\n${out}`)
  assert.ok(out.includes(viaScan), '扫盘应找到任意名字的安装')
  assert.ok(out.includes(viaLnk), '快捷方式应找到 AppData 里的安装')
}
// 内存：exe 认 NODE_OPTIONS 的堆上限；在 256MB 堆下处理解码后几百 MB 的会话
{
  const v = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=300' } })
  console.log(`$ NODE_OPTIONS=--max-old-space-size=300 dsm --version\n${v.stdout}${v.stderr}`)
  const lim = Number(/堆上限 (\d+) MB/.exec(v.stdout)?.[1])
  assert.ok(lim >= 300 && lim < 500, `NODE_OPTIONS 没生效：堆上限 ${lim} MB`)
  const big = join(root, 'big'); mkdirSync(big)
  await buildBigHome(big, 200)
  for (const args of [['list', '--all'], ['empty'], ['repair'], ['loops'], ['tail', 'session-huge']]) {
    const r = spawnSync(exe, ['--home', big, '--force', '--yes', ...args], { encoding: 'utf8', timeout: 600000, maxBuffer: 64 << 20, env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=256', APPDATA: join(root, 'appdata') } })
    const out = `${r.stdout}${r.stderr}`
    console.log(`$ dsm ${args.join(' ')}（256MB 堆，大会话）  (退出码 ${r.status})\n${out.slice(-600)}`)
    assert.doesNotMatch(out, /heap out of memory|Allocation failed|Invalid string length/)
    assert.equal(r.status, 0)
  }
}
console.log('冒烟测试通过')
