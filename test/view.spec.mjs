import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tags, withChildren } from '../src/view.mjs'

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
