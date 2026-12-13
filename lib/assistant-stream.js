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
  const type = typeof record.type === 'string' ? record.type : '';

  // 2026-12-13 实测的块协议（deepseek-flash 的真实帧，见 channel.log 的 chunk shape）：
  //   {"type":"block-start","index":0,"blockType":"reasoning"}
  //   {"type":"reasoning-delta","index":0,"text":"He"}
  //   {"type":"block-end","index":0,"block":{"type":"reasoning","text":"…"}}
  //   {"type":"tool-call-delta","index":1,"id":"…","name":"pwsh","argumentsDelta":""}
  //   {"type":"usage",…} / {"type":"finish",…}
  // 正文对应的是 text-delta / text 块；推理与工具调用一律不进卡片。
  switch (type) {
    case 'text-delta':
    case 'text':
      return typeof record.text === 'string' ? record.text : '';
    case 'block-end': {
      const block = record.block;
      if (block && typeof block === 'object') {
        const inner = /** @type {Record<string, unknown>} */ (block);
        if ((inner.type === 'text' || inner.type === undefined) && typeof inner.text === 'string') return inner.text;
      }
      return '';
    }
    case 'reasoning-delta':
    case 'reasoning':
    case 'thinking-delta':
    case 'thinking':
    case 'block-start':
    case 'tool-call-delta':
    case 'tool-call-start':
    case 'tool-call-end':
    case 'usage':
    case 'finish':
      return '';
    default:
      break;
  }

  // 未知 type 的兜底：仍然拒绝推理字段，只认明确的文本字段，避免把思考当正文推出去。
  if (record.reasoning !== undefined || record.reasoningContent !== undefined) return '';
  if (typeof record.text === 'string') return record.text;
  if (typeof record.delta === 'string') return record.delta;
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
/**
 * 从推理帧里抽出思考文本。
 *
 * 用户要看到「模型在思考」的过程，但最终卡片不能留它：
 * 流式期间当作当前段显示，正文一开始就整体替换，收尾只写最终结论。
 * @param {unknown} chunk - one assistant chunk.
 * @returns {string} thinking delta, possibly empty.
 */
export function chunkReasoning(chunk) {
  if (!chunk || typeof chunk !== 'object') return '';
  const record = /** @type {Record<string, unknown>} */ (chunk);
  const type = typeof record.type === 'string' ? record.type : '';
  if (type === 'reasoning-delta') return typeof record.text === 'string' ? record.text : '';
  if (type === 'block-end') {
    const block = record.block;
    if (block && typeof block === 'object' && /** @type {Record<string, unknown>} */ (block).type === 'reasoning') {
      const text = /** @type {Record<string, unknown>} */ (block).text;
      return typeof text === 'string' ? text : '';
    }
  }
  return '';
}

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
