/**
 * The channel's user-editable settings: schema, defaults, and request validation.
 *
 * Storage is this plugin's own state file, not DSH's `dsh-settings` namespace. That
 * namespace is not usable from a profile-installed plugin here: the service object a
 * plugin can reach exposes no `register()` (its keys are
 * `ctx,name,ownerContext,revisions,closed,scheduled,presentations`), so the earlier
 * attempt logged `settings service unusable` and the page had nothing to read.
 *
 * Every field below changes real behaviour; `test/smoke.mjs` asserts the wiring, so a
 * setting cannot quietly become decorative.
 */
import { DEFAULT_PRESENCE_NOTE } from './persona.js';

/** Values used when a setting has never been stored. */
export const DEFAULT_SETTINGS = {
  /** Subscribe to Feishu events when DSH starts. */
  autoStart: true,
  /** Framing prepended to every inbound message and used as the persona section. */
  presenceNote: DEFAULT_PRESENCE_NOTE,
  /** Longest single Feishu message before a reply is split. */
  maxReplyChars: 3_500,
  /** How long a turn may stay silent before buffered assistant text is flushed anyway. */
  mergeWindowMs: 20_000,
  /**
   * 2026-10-28：本轮回复改成「一条消息持续编辑」后，两次编辑之间的最小间隔。
   * 飞书单次编辑往返约 850ms，低于这个值只会堆积请求而不会更快。
   */
  editThrottleMs: 900,
  /**
   * 流式过程中只显示最近多少字（注意力窗口）。
   * 2026-12-13 用户要求：卡片全量叠加后，超过长度让前面的内容消失，只留最近一段。
   * 收尾（已完成）时用满 maxReplyChars，保证最终答复完整可读。
   */
  streamWindowChars: 1200,
  /** Quiet period before reattaching a closed reply stream. */
  settleMs: 400,
  /** Working directory for new Feishu conversations; empty means `$DSH_HOME/feishu`. */
  workspacePath: '',
  /**
   * 入站白名单（chatId，逗号或空白分隔）。为空时**拒绝所有入站消息**（默认拒绝）。
   * 2026-12-16 起支持填 `ALL`（或 `*`）：不做白名单，全部群聊入站放行。
   *
   * 2026-12-15：社区索引复核指出 `allowedChatIds: []` 时默认全放行——任意能触达机器人的
   * 聊天/群成员都能操控会话、代答审批。改成默认拒绝，并要求显式配置白名单。
   */
  allowedChatIds: '',
  /**
   * Whether a session that is NOT bound to a Feishu chat may still use
   * `send_to_feishu`. Off by default: with more than one channel installed, a loose
   * rule is how content ends up in the wrong conversation.
   */
  allowCrossSessionNotify: false,
  /**
   * Whether permission prompts and multiple-choice questions go to the phone instead
   * of the desktop pane. On by default: that is the point of the feature, and a
   * phone-only user would otherwise stall at a dialog they cannot see.
   */
  answerOnPhone: true,
  /**
   * Whether a session created from Feishu starts with full file access and no approval
   * prompts (`danger-full-access` + `approval/policy: never`).
   *
   * Off by default, deliberately: an installed plugin must not switch off the user's
   * safety net on its own. Turning it on is the honest fix for a phone-only user who
   * would otherwise stall on an approval dialog they cannot see — but then the agent in
   * that session stops asking.
   */
  fullAccessForNewSessions: false,
};

/** Bounds that keep a mistyped value from disabling the channel. */
const LIMITS = {
  maxReplyChars: { min: 200, max: 20_000 },
  mergeWindowMs: { min: 1_000, max: 600_000 },
  editThrottleMs: { min: 200, max: 10_000 },
  streamWindowChars: { min: 200, max: 20_000 },
  settleMs: { min: 0, max: 30_000 },
};

/**
 * Coerce one stored or submitted value to a usable setting.
 * @param {string} key - setting name.
 * @param {unknown} value - candidate value.
 * @returns {unknown} the normalized value, or undefined when it is unusable.
 */
function normalize(key, value) {
  if (
    key === 'autoStart'
    || key === 'allowCrossSessionNotify'
    || key === 'answerOnPhone'
    || key === 'fullAccessForNewSessions'
  ) {
    return typeof value === 'boolean' ? value : undefined;
  }
  if (key === 'presenceNote' || key === 'workspacePath') {
    return typeof value === 'string' ? value : undefined;
  }
  // 2026-12-15：入站白名单（逗号/空白分隔的 chatId）。空 = 拒绝所有入站（默认拒绝）。
  if (key === 'allowedChatIds') {
    if (Array.isArray(value)) return value.filter((v) => typeof v === 'string').join(',');
    return typeof value === 'string' ? value : undefined;
  }
  if (key in LIMITS) {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
    if (!Number.isFinite(parsed)) return undefined;
    const { min, max } = LIMITS[key];
    return Math.round(Math.min(max, Math.max(min, parsed)));
  }
  return undefined;
}

/**
 * Resolve stored settings over the defaults, field by field.
 * @param {{ settings?: Record<string, unknown> } | undefined} state - parsed state document.
 * @returns {typeof DEFAULT_SETTINGS} every setting, defaults filled in.
 */
export function resolveSettings(state) {
  const stored = state && typeof state === 'object' && state.settings && typeof state.settings === 'object' ? state.settings : {};
  /** @type {Record<string, unknown>} */
  const resolved = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (stored[key] === undefined) continue;
    const value = normalize(key, stored[key]);
    if (value !== undefined) resolved[key] = value;
  }
  if (typeof resolved.presenceNote !== 'string' || resolved.presenceNote.trim() === '') {
    resolved.presenceNote = DEFAULT_PRESENCE_NOTE;
  }
  return /** @type {typeof DEFAULT_SETTINGS} */ (resolved);
}

/**
 * Keep the usable fields of a submitted patch.
 *
 * A wrong-typed field is dropped rather than defaulted, so a malformed request leaves
 * the stored value alone instead of silently resetting it.
 * @param {unknown} body - parsed request body.
 * @returns {Record<string, unknown>} a patch containing only understood fields.
 */
export function readSettingsPatch(body) {
  const source = body && typeof body === 'object' ? /** @type {Record<string, unknown>} */ (body) : {};
  /** @type {Record<string, unknown>} */
  const patch = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (source[key] === undefined) continue;
    const value = normalize(key, source[key]);
    if (value !== undefined) patch[key] = value;
  }
  return patch;
}

/**
 * The payload the settings page renders: effective values plus the defaults it can
 * reset to.
 * @param {{ settings?: Record<string, unknown> } | undefined} state - parsed state document.
 * @returns {{ settings: typeof DEFAULT_SETTINGS, defaults: typeof DEFAULT_SETTINGS }} both layers.
 */
export function settingsForPage(state) {
  return { settings: resolveSettings(state), defaults: { ...DEFAULT_SETTINGS } };
}

/**
 * A short human description of one setting, used by `/diag` and the page header.
 * @param {string} key - setting name.
 * @returns {string} description.
 */
export function describeSetting(key) {
  const descriptions = {
    autoStart: '开机自动订阅飞书事件',
    presenceNote: '手机人格提示词',
    maxReplyChars: '单条回复最大字数',
    mergeWindowMs: '回合静默兜底（毫秒）',
  editThrottleMs: '草稿编辑节流（毫秒）',
  streamWindowChars: '流式窗口字数',
    settleMs: '重连静默（毫秒）',
    workspacePath: '新会话工作目录',
    allowCrossSessionNotify: '允许非绑定会话推送',
    allowedChatIds: '允许的聊天 ID（逗号分隔，空=全部拒绝）',
    answerOnPhone: '在飞书上回答弹窗',
    fullAccessForNewSessions: '新会话使用完全权限',
  };
  return descriptions[key] ?? key;
}
