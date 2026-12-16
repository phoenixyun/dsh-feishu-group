/**
 * 每条回复的 token 用量：归一、累加、页脚格式化。
 *
 * 数据来源（2026-12-16 实测 DSH 会话事件）：每一轮里，模型每调用一次就产生一条
 * `assistant/message`，其 `data.usage` 形如
 *   { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }
 * 且 totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens。
 * 一轮可能包含多次调用（工具调用后再问模型），所以「本轮用量」是这些调用的逐项之和。
 *
 * 纯函数、不碰 IO，便于离线测试。
 *
 * @module dsh-feishu-group/token-usage
 */

/** 参与累加的字段（与 DSH 的 usage 对象同名）。 */
export const USAGE_FIELDS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
]);

/**
 * 取一个非负整数 token 数；缺失/非法按 0。
 * @param {unknown} value - raw field.
 * @returns {number} non-negative integer.
 */
function amount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * 把一条原始 usage 归一成计数器；没有任何 token 字段时返回 undefined。
 * 兼容直接传 `data.usage`，也兼容传整条 `{ type: 'usage', usage: {...} }` 流式块。
 * @param {unknown} raw - one usage record.
 * @returns {{ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, totalTokens: number, calls: number } | undefined} normalized usage.
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = /** @type {Record<string, unknown>} */ (raw);
  const nested = record.usage && typeof record.usage === 'object' ? /** @type {Record<string, unknown>} */ (record.usage) : undefined;
  const source = nested ?? record;
  const hasAny = USAGE_FIELDS.some((key) => typeof source[key] === 'number' && Number.isFinite(source[key]));
  if (!hasAny) return undefined;
  const inputTokens = amount(source.inputTokens);
  const outputTokens = amount(source.outputTokens);
  const cacheReadTokens = amount(source.cacheReadTokens);
  const cacheWriteTokens = amount(source.cacheWriteTokens);
  const derived = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = typeof source.totalTokens === 'number' && Number.isFinite(source.totalTokens) ? amount(source.totalTokens) : derived;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, calls: 1 };
}

/**
 * 把一条 usage 加进本轮累计；返回新对象，不改入参。
 * @param {{ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, totalTokens: number, calls: number } | undefined | null} total - accumulated usage.
 * @param {unknown} raw - one usage record.
 * @returns {{ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, totalTokens: number, calls: number } | undefined} new total.
 */
export function addUsage(total, raw) {
  const one = normalizeUsage(raw);
  if (!one) return total ?? undefined;
  const base = total ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, calls: 0 };
  return {
    inputTokens: base.inputTokens + one.inputTokens,
    outputTokens: base.outputTokens + one.outputTokens,
    cacheReadTokens: base.cacheReadTokens + one.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + one.cacheWriteTokens,
    totalTokens: base.totalTokens + one.totalTokens,
    calls: base.calls + 1,
  };
}

/**
 * 千分位整数。
 * @param {number} n - integer.
 * @returns {string} grouped digits.
 */
function grouped(n) {
  return amount(n).toLocaleString('en-US');
}

/**
 * 卡片页脚：一行讲清本轮一共花了多少 token，以及各分项。
 * 没有任何用量（本地命令回复、还没调用过模型）时返回空串，不硬塞 0。
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, totalTokens?: number, calls?: number } | null | undefined} usage - turn total.
 * @returns {string} footer line, or ''.
 */
export function formatTokenUsage(usage) {
  if (!usage || !(Number(usage.calls) > 0)) return '';
  return [
    `🔢 本轮 tokens：合计 ${grouped(usage.totalTokens)}`,
    `输入 ${grouped(usage.inputTokens)}`,
    `缓存读 ${grouped(usage.cacheReadTokens)}`,
    `缓存写 ${grouped(usage.cacheWriteTokens)}`,
    `输出 ${grouped(usage.outputTokens)}`,
  ].join('｜');
}
