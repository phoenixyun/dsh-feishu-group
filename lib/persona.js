/**
 * The channel's model-facing contract.
 *
 * The framing text lives here as a single default that both carriers use:
 *
 *   - the persona-prefix prompt section on the agent's scope, and
 *   - the prefix of every inbound message.
 *
 * It is a *setting* (`presenceNote`), not a constant: the phone framing is the one
 * piece of wording a user actually wants to tune, and the settings page edits this
 * value. The send instructions below are not configurable — they describe what this
 * channel's tools do, so they must stay true to the code.
 */

/** Section name, ordered at the deployment persona prefix position. */
export const CHANNEL_SECTION = 'deployment:persona-prefix';

/** Prompt-section order for {@link CHANNEL_SECTION}. */
export const CHANNEL_SECTION_ORDER = 0;

/**
 * Default `presenceNote`.
 *
 * Deliberately the user's own wording: the point of the text is that a model reading
 * it stops telling a phone user to open a path on the PC.
 */
export const DEFAULT_PRESENCE_NOTE = [
  '[渠道：飞书] 你在和飞书上的用户对话，对方在手机上，看不到这台电脑的屏幕和文件系统。',
  '不要让他去“打开某个路径”或“看某个文件”。需要给他看东西时，直接发送：图片或视频会显示成照片/视频，其他文件会作为附件发过去。回复尽量简短，适合手机阅读。',
].join('\n');

/**
 * How to reply through this channel. Static on purpose: it describes the shipped
 * tools, and a stale edit here would promise behaviour the code does not have.
 */
export const SEND_INSTRUCTIONS = [
  '最终答复直接写在你的最终回复正文里（系统会自动发成卡片）；中途进度、附件说明才用 send_to_feishu 工具。',
  '- 只发文字：text 传内容即可。',
  '- 发文件/图片：把本机路径填进 files（绝对路径，或相对当前工作目录），说明放 text。',
  '- 图片、视频会直接显示；其他类型作为附件发送。',
  '- 判断标准：手机上看得清的内容（截图、图表、成品图、短视频）就发文件；只需要一句话结论时就别发文件。',
  '- 不要发送只有本机才有意义的中间产物（临时脚本、日志、依赖目录）。',
  '- 不要用 send_to_feishu 发最终答复后，只在正文写“已发送”：卡片收尾只保留最终回复正文。',
  '- 其它渠道的发送工具指向的是别人，用了就会发错人，一律不要碰。',
].join('\n');

/**
 * Build the persona prefix for one conversation.
 * @param {{ chatTitle?: string, note?: string }} [context] - conversation label and the configured note.
 * @returns {string} the section text.
 */
export function channelPersona(context = {}) {
  const note = typeof context.note === 'string' && context.note.trim() ? context.note.trim() : DEFAULT_PRESENCE_NOTE;
  const parts = [note];
  if (context.chatTitle) parts.push(`本次对话：${context.chatTitle}`);
  parts.push('', SEND_INSTRUCTIONS);
  return parts.join('\n').trim();
}

/**
 * Build the prefix that rides one inbound message.
 *
 * The same note is repeated here rather than trusted to the prompt section: an
 * adopted or resumed session can lack the scoped agent context that section needs,
 * and this is exactly the instruction that must never be missing.
 * @param {string} text - the user's message.
 * @param {string} [note] - the configured note.
 * @returns {string} the prompt text.
 */
export function buildPrompt(text, note) {
  const framing = typeof note === 'string' && note.trim() ? note.trim() : DEFAULT_PRESENCE_NOTE;
  return ['[飞书消息]', framing, '', text].join('\n');
}
