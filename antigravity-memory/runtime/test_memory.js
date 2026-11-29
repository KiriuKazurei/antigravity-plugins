'use strict';

const assert = require('node:assert');
const mem = require('./memory.js');

// 1. 标签解析与去重
assert.deepStrictEqual(mem.parseTagsInput('#gate, workflow，#gate  phase'), ['gate', 'workflow', 'phase']);

// 2. 四视图过滤与关键词检索
const sample = [
  { id: '1', kind: 'long_term', status: 'active', category: 'workflow', pinned: true, title: '门禁审查', content: '模块完成后跑 check', tags: ['gate'] },
  { id: '2', kind: 'mistake', status: 'active', category: 'bug', severity: 'high', title: 'EPERM 错误', content: '重试一次', error_signature: 'EPERM mkdir', tags: ['win'] },
  { id: '3', kind: 'rp', status: 'active', category: 'event', rp_profile: 'cyber-2099', title: '仓库接头', content: '交接芯片', tags: ['夜之城'] },
  { id: '4', kind: 'long_term', status: 'candidate', category: 'style', title: '简洁回复', content: '偏好结论先行', tags: [] },
];

assert.strictEqual(mem.filterMemories(sample, { tab: 'long_term' }).length, 2);
assert.strictEqual(mem.filterMemories(sample, { tab: 'long_term', quickFilter: 'pinned' }).length, 1);
assert.strictEqual(mem.filterMemories(sample, { tab: 'mistake', query: 'eperm', quickFilter: 'high' }).length, 1);
assert.strictEqual(mem.filterMemories(sample, { tab: 'rp', rpProfile: 'cyber-2099' }).length, 1);
assert.strictEqual(mem.filterMemories(sample, { tab: 'rp', rpProfile: 'other-world' }).length, 0);
assert.strictEqual(mem.filterMemories(sample, { tab: 'candidate' }).length, 1);

// 3. 统计格式化
const st = mem.buildQuickExportStats({ total: 4, long_term: 2, mistake: 1, rp: 1, candidate: 1 });
assert.deepStrictEqual(st, { total: 4, longTerm: 2, mistake: 1, rp: 1, candidate: 1 });

console.log('antigravity-memory runtime unit tests passed!');
