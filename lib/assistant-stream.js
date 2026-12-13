/**
 * 助手文本的增量提取与去重（真流式的两块积木）。
 *
 * 背景（2026-12-13 第一性原理排查的结论）：
 * `SessionFollowRequest` 有 `assistantStream?: true`，打开后 `SessionFollowFrame` 会多出
 * `{ type: 'assistant-stream', frame }`，其中 `frame.type` 取 `start | chunk | end`，
 * `chunk` 是模型侧的原始增量（`JsonValue`，厂商形状不同）。
 * 我们的 followSession 之前没传这个开关，所以只能拿到「整块 assistant/message」，
 * 这就是飞书卡片"一次性出来"的根本原因，不是节流也不是渲染的问题。
 *
 * 这一层只做两件事，纯函数、可离线测：
 *   1. `chunkText`：把各家的 chunk 形状统一抽成纯文本增量；
 *   2. `reconcile`：增量已经流过了，随后的整块消息不能再说一遍（去重）。
 *
 * @module dsh-feishu-group/assistant-stream
 */

/**
 * 从一帧 chunk 里抽出可见文本增量。
 *
 * 兼容的形状（按实测顺序扩展，宁多勿漏，抽不出就当空串跳过）：
 *   - 字符串本身
 *   - `{ text }` / `{ content }`（纯文本字段）
 *   - `{ type: 'text', text }`（内容块）
 *   - `{ delta: { content } }` / `{ delta: { text } }`（OpenAI 风格）
 *   - `{ choices: [{ delta: { content } }] }`（OpenAI 流式）
 * 推理内容（`reasoning*`）不算可见正文，忽略。
 * @param {unknown} chunk - one assistant chunk.
 * @returns {string} visible delta, possibly empty.
 */
export function chunkText(chunk) {
  if (chunk === null || chunk === undefined) return '';
  if (typeof chunk === 'string') return chunk;
  if (typeof chunk !== 'object') return '';

  const record = /** @type {Record<string, unknown>} */ (chunk);

  // 推理/思考类字段一律不当作正文
  if (record.type === 'reasoning' || record.type === 'thinking' || record.reasoning !== undefined) return '';

  if (typeof record.text === 'string') return record.text;
  if (typeof record.content === 'string') return record.content;
  // 2026-12-13 实测：DSH 的 chunk 是「块协议」，delta 字段可能直接是字符串
  if (typeof record.delta === 'string') return record.delta;
  if (typeof record.data === 'string') return record.data;

  if (record.delta && typeof record.delta === 'object') {
    const delta = /** @type {Record<string, unknown>} */ (record.delta);
    if (typeof delta.content === 'string') return delta.content;
    if (typeof delta.text === 'string') return delta.text;
  }

  if (Array.isArray(record.choices)) {
    let out = '';
    for (const choice of record.choices) {
      const delta = choice && typeof choice === 'object' ? /** @type {Record<string, unknown>} */ (choice).delta : undefined;
      if (delta && typeof delta === 'object' && typeof /** @type {Record<string, unknown>} */ (delta).content === 'string') {
        out += /** @type {Record<string, unknown>} */ (delta).content;
      }
    }
    return out;
  }

  return '';
}

/**
 * 整块消息到达时，算出「还没说过的那部分」。
 *
 * 流式时增量已经写进卡片；durable 的 `assistant/message` 往往把同一段话再送一遍。
 * 规则：整块内容若已被流过的文本覆盖（相等或前缀），返回空串；否则返回差值部分。
 * 流式没有覆盖到（例如 chunk 形状不认识）时，整块内容照常补上——不丢内容优先。
 * @param {string} streamed - text already streamed for this attempt.
 * @param {string} durable - full text from the durable message.
 * @returns {string} the remainder that still needs appending.
 */
export function reconcile(streamed, durable) {
  const full = String(durable ?? '');
  const seen = String(streamed ?? '');
  if (!full) return '';
  if (!seen) return full;
  if (full === seen) return '';
  // 增量通常比整块更碎（可能中间少了空行/空白），用「去掉空白后比对」判断覆盖
  const squash = (text) => text.replace(/\s+/g, '');
  if (squash(full) === squash(seen)) return '';
  // 整块内容已经包含在流过的文本里（前缀、后缀或中间）→ 不重复
  if (squash(seen).includes(squash(full))) return '';
  if (full.startsWith(seen)) return full.slice(seen.length);
  // 覆盖不了就补整块，宁可重复也不丢
  return full;
}
