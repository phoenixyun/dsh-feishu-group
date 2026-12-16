// 每轮 token 页脚：纯函数 + 通知中枢集成（离线、无网络）。
// 运行：node test/usage.mjs
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addUsage, formatTokenUsage, normalizeUsage } from '../lib/token-usage.js';
import { createNotifyCenter } from '../lib/notify-center.js';
import { FeishuChannel } from '../lib/runtime-v18.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    console.error(`FAIL - ${name}`);
    throw error;
  }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 真实样例：2026-12-16 19:18:59 本会话 turn 1175 step 9 的 data.usage。
const real = { inputTokens: 2230, outputTokens: 596, cacheReadTokens: 87552, cacheWriteTokens: 0, totalTokens: 90378 };
const real2 = { inputTokens: 7653, outputTokens: 1582, cacheReadTokens: 69760, cacheWriteTokens: 0, totalTokens: 78995 };

check('归一：真实 usage 字段原样保留', () => {
  assert.deepEqual(normalizeUsage(real), { ...real, calls: 1 });
});
check('归一：兼容流式 {type:usage, usage:{...}} 包装', () => {
  assert.deepEqual(normalizeUsage({ type: 'usage', usage: real }), { ...real, calls: 1 });
});
check('归一：空对象/非对象返回 undefined', () => {
  assert.equal(normalizeUsage(undefined), undefined);
  assert.equal(normalizeUsage({}), undefined);
  assert.equal(normalizeUsage({ type: 'text-delta', text: 'x' }), undefined);
});
check('累加：多次模型调用逐项相加、不修改入参', () => {
  const first = addUsage(undefined, real);
  const both = addUsage(first, real2);
  assert.deepEqual(both, {
    inputTokens: 9883,
    outputTokens: 2178,
    cacheReadTokens: 157312,
    cacheWriteTokens: 0,
    totalTokens: 169373,
    calls: 2,
  });
  assert.deepEqual(first, { ...real, calls: 1 });
  assert.equal(both.totalTokens, both.inputTokens + both.outputTokens + both.cacheReadTokens + both.cacheWriteTokens);
});
check('累加：无效 usage 不改变累计', () => {
  const first = addUsage(undefined, real);
  assert.equal(addUsage(first, undefined), first);
  assert.equal(addUsage(first, { nope: 1 }), first);
  assert.equal(addUsage(undefined, null), undefined);
});
check('页脚：一行含合计与四个分项，千分位', () => {
  const both = addUsage(addUsage(undefined, real), real2);
  assert.equal(formatTokenUsage(both), '🔢 本轮 tokens：合计 169,373｜输入 9,883｜缓存读 157,312｜缓存写 0｜输出 2,178');
});
check('页脚：缓存写非零也计入并显示', () => {
  const u = addUsage(undefined, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 400, totalTokens: 820 });
  assert.equal(formatTokenUsage(u), '🔢 本轮 tokens：合计 820｜输入 100｜缓存读 300｜缓存写 400｜输出 20');
});
check('页脚：没有用量返回空串，不显示 0', () => {
  assert.equal(formatTokenUsage(undefined), '');
  assert.equal(formatTokenUsage(null), '');
  assert.equal(formatTokenUsage({ totalTokens: 0, calls: 0 }), '');
});
check('页脚：totalTokens 缺失时由分项求和', () => {
  const u = normalizeUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 });
  assert.equal(u.totalTokens, 10);
});

// ---------- 通知中枢：页脚必须出现在卡片最尾部，且不参与正文截断 ----------
function harness(options = {}) {
  const writes = [];
  let seq = 0;
  const center = createNotifyCenter({
    sendCard: async (request) => {
      writes.push({ op: 'send', ...request });
      seq += 1;
      return `om_${seq}`;
    },
    patchCard: async (request) => {
      writes.push({ op: 'patch', ...request });
    },
    sendMedia: async () => {},
    editThrottleMs: options.editThrottleMs ?? 5,
    maxReplyChars: options.maxReplyChars ?? 3500,
    windowChars: options.windowChars ?? 1200,
  });
  return { center, writes };
}

// 1) 一轮两次模型调用：收尾卡片正文 + 页脚（两次之和）
{
  const { center, writes } = harness();
  await center.open('chatA', '已收到，正在处理…');
  assert.ok(!writes.at(-1).text.includes('tokens'));
  // 第一步只有工具调用（无正文），但有 usage
  center.setUsage('chatA', addUsage(undefined, real));
  await delay(20);
  assert.ok(writes.at(-1).text.includes('合计 90,378'), '只用量的更新也要 patch 出去');
  // 第二步出正文，再带一次 usage
  center.appendBlock('chatA', '最终结论：已完成。');
  center.setUsage('chatA', addUsage(addUsage(undefined, real), real2));
  await center.finish('chatA');
  const final = writes.filter((w) => w.op === 'patch').at(-1);
  assert.equal(final.text, '最终结论：已完成。\n\n🔢 本轮 tokens：合计 169,373｜输入 9,883｜缓存读 157,312｜缓存写 0｜输出 2,178');
  assert.equal(final.status, '已完成');

  // 2) 下一轮从零开始：新卡片先没有上一轮的页脚
  const before = writes.length;
  await center.open('chatA', '已收到，正在处理…');
  const nextCard = writes.slice(before).find((w) => w.op === 'send');
  assert.ok(nextCard, '下一轮应新建卡片');
  assert.equal(nextCard.text, '已收到，正在处理…');
  assert.ok(!nextCard.text.includes('tokens'));
  await center.finish('chatA');
  passed += 1;
  console.log(`ok ${passed} - 通知中枢：两次调用累计、仅用量变化也刷新、收尾带页脚、下轮清零`);
}

// 3) 超长正文被截断时页脚仍完整保留在最尾部
{
  const marker = '\n\n……（已超出单条上限，后略）\n\n';
  const { center, writes } = harness({ maxReplyChars: 300 });
  await center.open('chatB', '已收到，正在处理…');
  center.appendDelta('chatB', '很长的正文'.repeat(200));
  center.setUsage('chatB', addUsage(undefined, real));
  await center.finish('chatB');
  const final = writes.at(-1);
  const footer = formatTokenUsage(addUsage(undefined, real));
  assert.ok(final.text.startsWith(marker), '正文应走截断保留尾部');
  assert.ok(final.text.endsWith(`\n\n${footer}`), '页脚必须在最尾部');
  assert.equal(final.text.split(footer).length - 1, 1, '页脚只出现一次');
  const body = final.text.slice(0, final.text.length - footer.length - 2);
  assert.ok(body.length <= 300, '正文仍受单条上限约束');
  passed += 1;
  console.log(`ok ${passed} - 通知中枢：正文截断不截页脚`);
}

// 4) 真 FeishuChannel.followLoop：混合工具步骤的整轮累计、下一轮清零
{
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-usage-'));
  const logs = [];
  const sent = [];
  const patched = [];
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: (line) => logs.push(line) });
  channel.cli.sendCard = async (request) => {
    sent.push(request);
    return { data: { message_id: `om_test_${sent.length}` } };
  };
  channel.cli.patchCard = async (request) => {
    patched.push(request);
    return { ok: true };
  };
  channel.resolveAgent = async () => ({ id: 'session-usage-test' });
  channel.followSession = () =>
    (async function* frames() {
      yield { type: 'snapshot', cursor: 0 };
      // 第一轮第一步：只调工具、没有正文，但有 usage
      yield { type: 'event', event: { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{}' }] }, usage: real } } };
      yield { type: 'event', event: { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, name: 'pwsh' } } };
      // 第一轮第二步：正文 + 第二次 usage
      yield { type: 'event', event: { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '第一轮结论：做完了。' }] }, usage: real2 } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } } };
      // 第二轮：用量必须从零重新累计
      yield { type: 'event', event: { type: 'assistant/message', seq: 5, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第二轮结论：好。' }] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 35 } } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } } };
    })();

  await channel.followLoop('oc_usage_test', 'session-usage-test', new AbortController().signal);
  assert.ok(sent.length >= 1, `应至少发出一张卡；logs=${logs.join(' | ').slice(-600)}`);
  const turn1 = sent[0];
  assert.equal(turn1.text, '第一轮结论：做完了。\n\n🔢 本轮 tokens：合计 169,373｜输入 9,883｜缓存读 157,312｜缓存写 0｜输出 2,178');
  assert.equal(turn1.status, '已完成');
  assert.equal(turn1.template, 'green');
  // 第二轮新建卡片（第一轮收尾后 cardId 已清空）：只含第二轮用量
  const turn2Cards = [...sent, ...patched].filter((r) => r.text.startsWith('第二轮结论：好。'));
  assert.ok(turn2Cards.length >= 1, '第二轮应写出卡片');
  assert.equal(turn2Cards.at(-1).text, '第二轮结论：好。\n\n🔢 本轮 tokens：合计 35｜输入 10｜缓存读 20｜缓存写 0｜输出 5');
  assert.ok(!turn2Cards.at(-1).text.includes('169,373'), '上一轮用量不能带进下一轮');
  passed += 1;
  console.log(`ok ${passed} - followLoop 集成：工具步+正文步累计成一整轮，第二轮清零（send=${sent.length} patch=${patched.length}）`);
}

console.log(`\n${passed} passed, 0 failed`);
