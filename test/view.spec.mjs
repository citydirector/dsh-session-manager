import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tags, withChildren, countKinds, kindsText, inheritArchived, rootsOf, cutChildren, tailCandidate } from '../src/view.mjs'

const s = (id, header = {}, extra = {}) => ({ id, header: { id, ...header }, ...extra })

test('tags：子代理会话标「子」，侧边对话标「侧」，普通会话不标', () => {
  assert.equal(tags(s('a', { origin: 'subagent', parentSession: 'p' })), '子')
  assert.equal(tags(s('b', { origin: 'side', parentSession: 'p' })), '侧')
  assert.equal(tags(s('c')), '')
  // 只有 parentSession、没有 origin 的旧式 fork 不算子会话
  assert.equal(tags(s('d', { parentSession: 'p' })), '')
  assert.equal(tags(s('e', { origin: 'side' }, { archived: true, pinned: true }), ['x']), '归档,置顶,侧,x')
})

test('withChildren：侧边对话和子代理会话一起跟随父会话（含孙辈）', () => {
  const all = [
    s('p'),
    s('side1', { origin: 'side', parentSession: 'p' }),
    s('sub1', { origin: 'subagent', parentSession: 'p' }),
    s('sub-of-side', { origin: 'subagent', parentSession: 'side1' }),
    s('other'),
    s('side-of-other', { origin: 'side', parentSession: 'other' }),
  ]
  const out = withChildren(all, [all[0]])
  assert.equal(out[0].id, 'p')
  assert.deepEqual(out.map((x) => x.id).sort(), ['p', 'side1', 'sub-of-side', 'sub1'])
  // 只选侧边对话时不会反过来带上父会话
  assert.deepEqual(withChildren(all, [all[1]]).map((x) => x.id).sort(), ['side1', 'sub-of-side'])
})

test('withChildren：只有 parentSession、没有 origin 的历史 fork 是独立会话，不跟随', () => {
  const all = [s('p'), s('fork', { parentSession: 'p' }), s('side', { origin: 'side', parentSession: 'p' })]
  assert.deepEqual(withChildren(all, [all[0]]).map((x) => x.id), ['p', 'side'])
})

test('countKinds / kindsText：子代理会话与侧边对话分开计数', () => {
  const list = [s('a', { origin: 'subagent', parentSession: 'p' }), s('b', { origin: 'side', parentSession: 'p' }), s('c', { origin: 'subagent', parentSession: 'a' })]
  assert.deepEqual(countKinds(list), { kids: 2, sides: 1 })
  assert.equal(kindsText(list), '2 个子代理会话、1 个侧边对话')
  assert.equal(kindsText(list.slice(1, 2)), '1 个侧边对话')
  assert.equal(kindsText([]), '')
})

test('inheritArchived：父会话归档后子代理会话和侧边对话随父归档（含孙辈），账里不写', () => {
  const all = [
    s('p', {}, { archived: true }),
    s('side1', { origin: 'side', parentSession: 'p' }),
    s('sub-of-side', { origin: 'subagent', parentSession: 'side1' }),
    s('fork', { parentSession: 'p' }),
    s('q'),
    s('side-q', { origin: 'side', parentSession: 'q' }, { archived: true }),
  ]
  inheritArchived(all)
  const m = Object.fromEntries(all.map((x) => [x.id, [Boolean(x.archived), x.archivedBy]]))
  assert.deepEqual(m.side1, [true, 'p'])
  assert.deepEqual(m['sub-of-side'], [true, 'p'])
  assert.deepEqual(m.fork, [false, undefined]) // 普通 fork 是独立会话
  assert.deepEqual(m.q, [false, undefined]) // 只归档侧边对话不会带上父会话
  assert.deepEqual(m['side-q'], [true, undefined])
  assert.equal(tags(all[1]), '随父归档,侧')
  assert.equal(tags(all[0]), '归档')
})

test('rootsOf：父子都选中只留父；只选侧边对话就是它自己', () => {
  const all = [s('p'), s('side1', { origin: 'side', parentSession: 'p' }), s('sub', { origin: 'subagent', parentSession: 'side1' })]
  assert.deepEqual(rootsOf(all, [all[2], all[0]]).map((x) => x.id), ['p'])
  assert.deepEqual(rootsOf(all, [all[1]]).map((x) => x.id), ['side1'])
  // 环不会死循环
  const loop = [s('x', { origin: 'side', parentSession: 'y' }), s('y', { origin: 'side', parentSession: 'x' })]
  assert.equal(rootsOf(loop, [loop[0]]).length, 1)
})

test('tail：侧边对话可作候选，子代理会话不行；截断点之后开出的子会话连同孙辈都清掉', () => {
  const v4 = { latest: { version: 4 } }
  assert.equal(tailCandidate(s('side', { origin: 'side', parentSession: 'p' }, v4)), true)
  assert.equal(tailCandidate(s('sub', { origin: 'subagent', parentSession: 'p' }, v4)), false)
  assert.equal(tailCandidate(s('plain', {}, v4)), true)
  assert.equal(tailCandidate(s('old', {}, { latest: { version: 3 } })), false)
  const all = [
    s('p'),
    s('early-side', { origin: 'side', parentSession: 'p', createdAt: 5 }),
    s('late-side', { origin: 'side', parentSession: 'p', createdAt: 20 }),
    s('late-sub', { origin: 'subagent', parentSession: 'p', createdAt: 30 }),
    s('sub-of-late-side', { origin: 'subagent', parentSession: 'late-side', createdAt: 1 }),
    s('late-fork', { parentSession: 'p', createdAt: 40 }),
  ]
  const cut = cutChildren(all, all[0], 10)
  assert.deepEqual(cut.map((x) => x.id).sort(), ['late-side', 'late-sub', 'sub-of-late-side'])
  assert.equal(kindsText(cut), '2 个子代理会话、1 个侧边对话')
})
