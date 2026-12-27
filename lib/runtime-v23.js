/**
 * The Feishu channel: subscriptions in, agent turns in the middle, messages out.
 *
 * Design notes
 * ------------
 * - One Feishu chat maps to one DSH session. The mapping is durable, so a DSH
 *   restart keeps the conversation on the same session log.
 * - Inbound text enters through `sessionController.prompt`, and the channel
 *   learns what the agent said by following that session's durable event stream.
 *   Nothing is scraped from a terminal or a UI.
 * - Outbound sends are serialized per chat by a small FIFO, because Feishu rates
 *   and orders messages per conversation, and because a turn can produce several
 *   chunks.
 * - `lark-cli` owns credentials, tokens and the local event bus; the channel only
 *   ever shells out to it.
 *
 * This is a versioned implementation module: see `channel.js` for why it is loaded
 * through a shim rather than imported directly.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { LarkCli, LarkCliError } from './lark-cli.js';
import { chunkReasoning, chunkText, reconcile } from './assistant-stream.js';
import { createNotifyCenter } from './notify-center.js';
import { addUsage } from './token-usage.js';
import { buildPrompt, channelPersona } from './persona.js';
import { resolveSettings } from './settings-store.js';
import { describeDelivery, markdownToPlainText, splitMessage, stageFile } from './text.js';

/** Implementation revision, in lockstep with this file's name. */
export const RUNTIME_VERSION = 'v23';

/** How long one event-consumer child is allowed to live before a clean restart. */
const CONSUMER_WINDOW_MS = 900_000;

/** Delay before re-entering the consumer after a failure. */
const CONSUMER_RETRY_MS = 5_000;

/**
 * The turn-flush safety net and the reattach settle window are settings
 * (`mergeWindowMs`, `settleMs`) rather than constants, so a user can trade latency
 * for fewer messages. Their defaults live in `settings-store.js`.
 */

const HELP_TEXT = [
  '【飞书 × DSH 指令】',
  '/new 名称 —— 开一个新对话（名称可省略）',
  '/list —— 列出飞书里用过的对话',
  '/switch N —— 切到第 N 个对话',
  '/current —— 当前对话',
  '/cancel —— 中断正在跑的任务',
  '/compact —— 压缩当前会话的上下文（要等这一轮结束、会话空闲）',
  '/diag、/status —— 自检：把会话激活/收发的实际状态发回来',
  '/enable、/disable —— 开启/关闭这个渠道（会记住）',
  '/help —— 这张表',
  '',
  '其他内容原样发给电脑上的 agent。',
].join('\n');

/**
 * @typedef {object} FeishuChannelOptions
 * @property {Record<string, unknown>} config - resolved plugin config.
 * @property {string} stateDir - durable directory for channel state.
 * @property {string} stagingDir - directory used for cwd-relative media copies.
 * @property {(line: string) => void} log - diagnostic sink.
 */

/**
 * 「发布口令」快速通道：只认纯口令，如「G0518、G0521，发布」「发布 G0518 G0521」。
 * 其它含「发布」的句子照常交给模型。命中后由本地 xhs_ops 脚本直发，不启动模型回合（0 token）。
 * @param {string} text - user message.
 * @returns {{ gens: string[] } | undefined} parsed generation ids.
 */
export function parsePublishCommand(text) {
  const trimmed = String(text ?? '').trim().replace(/[。.!！\s]+$/u, '');
  const m = /^发布[\s:：,，]*[（(\[【]?\s*((?:G\d{4})(?:[\s,，、;；]*G\d{4})*)\s*[）)\]】]?$/iu.exec(trimmed)
    ?? /^[（(\[【]?\s*((?:G\d{4})(?:[\s,，、;；]*G\d{4})*)\s*[）)\]】]?[\s:：,，]*发布$/iu.exec(trimmed);
  if (!m) return undefined;
  const gens = [...new Set((m[1].match(/G\d{4}/giu) ?? []).map((g) => g.toUpperCase()))];
  return gens.length > 0 ? { gens } : undefined;
}

/**
 * 调本地发布脚本（powershell），返回它最后一行 JSON。脚本自己的预检/幂等/状态机原样生效。
 * @param {string} script - run_publish_latest.ps1 的绝对路径。
 * @param {string} gen - Gxxxx（已由 parsePublishCommand 校验）。
 * @param {string} requestId - 幂等键（由 messageId + gen 派生）。
 * @returns {Promise<Record<string, any>>} parsed result JSON.
 */
function runXhsPublish(script, gen, requestId, progressFile = '') {
  const quote = (s) => `'${String(s).replace(/'/gu, "''")}'`;
  // 2026-12-19：生成侧先落文案源，ready pack 由发布时确定性生成；缺 ready pack 不再直接失败。
  // 2026-12-19：steps append to progressFile, the channel polls it into one Feishu progress card.
  const progressArg = progressFile ? ` -ProgressFile ${quote(progressFile)}` : '';
  const command = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & ${quote(script)} -Yes -AutoPrepare -Gen ${gen} -RequestId ${quote(requestId)} ${progressArg} -Json; exit $LASTEXITCODE`;
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { cwd: path.dirname(path.dirname(script)), windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
        const errOut = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
        let parsed;
        for (const line of out.split(/\r?\n/u).reverse()) {
          const s = line.trim();
          if (!s.startsWith('{')) continue;
          try { parsed = JSON.parse(s); break; } catch { /* keep looking */ }
        }
        if (!parsed) {
          parsed = { ok: false, code: 'no_json_output', message: [error?.message, errOut.trim()].filter(Boolean).join(' | ').slice(0, 300) };
        }
        resolve(parsed);
      },
    );
  });
}

/**
 * 把 xhs_ops 发布结果 JSON 变成手机上一眼看懂的一行。
 * @param {string} gen - generation id.
 * @param {Record<string, any>} result - parsed result JSON.
 * @returns {string} concise line.
 */
export function formatPublishResult(gen, result) {
  if (result?.duplicate || result?.code === 'already_published') {
    const at = result.published_at ? `（${result.published_at.slice(-8)}）` : '';
    return `${gen} 已发布过${at}，不重发`;
  }
  if (result?.ok) {
    const title = result.title ? `《${result.title}》` : '';
    const at = result.published_at ? ` 已提交 ${result.published_at.slice(-8)}` : ' 已提交';
    const status = result.platform?.status ? ` · 平台：${result.platform.status}` : '';
    const wb = result.writeback;
    const tables = wb && wb.ledger && wb.topic && wb.batch ? ' · 三表已回写' : '';
    return `${gen} ${title}${at}${status}${tables}`.replace(/\s+/gu, ' ').trim();
  }
  const detail = String(result?.message ?? result?.detail ?? result?.error ?? '').replace(/\s+/gu, ' ').slice(0, 160);
  return `${gen} 未发布：${result?.code ?? 'unknown'}${detail ? ` — ${detail}` : ''}`;
}

/** The channel's live state machine. */
export class FeishuChannel {
  /**
   * @param {FeishuChannelOptions} options - wiring and locations.
   */
  constructor(options) {
    this.config = options.config;
    this.stateDir = options.stateDir;
    this.stagingDir = options.stagingDir;
    this.log = options.log;
    /**
     * Effective user settings. Loaded from the state file by `loadState`, replaced by
     * `applySettings`, and read directly by the send/receive paths, so a saved change
     * takes effect without a restart.
     *
     * The composition entry seeds `autoStart`: the plugin row's `config` is the base
     * layer, and a stored user setting overrides it. Without this seeding, a
     * deployment that configured `autoStart: false` would subscribe anyway.
     * @type {ReturnType<typeof resolveSettings>}
     */
    this.settings = resolveSettings({ settings: { autoStart: this.config.autoStart !== false } });
    /**
     * Injected by the host: re-resolve derived state after a settings change (today,
     * the workspace, which depends on `workspacePath`).
     * @type {((settings: object) => Promise<void>) | undefined}
     */
    this.onSettingsApplied = undefined;
    /** @type {Record<string, { chatId: string, sessionId: string, title?: string, createdAt: number, lastUsedAt: number }>} */
    this.bindings = {};
    /** @type {string | undefined} */
    this.lastChatId = undefined;
    this.lastSessionId = undefined;
    /** @type {Map<string, AbortController>} */
    this.followers = new Map();
    /**
     * Pending permission/question prompts, keyed by chat.
     *
     * The harness awaits the answer inside the turn, so the value is held here until
     * the user's next message settles it. One per chat on purpose: two open prompts in
     * one conversation would make a single reply ambiguous.
     * @type {Map<string, { kind: string, body: string, accept: (text: string) => unknown, settle: (value: unknown) => void }>}
     */
    this.interactions = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.outbound = new Map();
    /** @type {string[]} */
    this.queue = [];
    this.active = false;
    /**
     * 通知中枢：本轮卡片流的唯一写入者（2026-12-13）。
     *
     * 之前 `followLoop` 和 `deliverToTurnCard` 各自 new/patch 卡片，同一段内容会发两遍；
     * 后来靠「5 分钟内接管」猜，长任务静默超时就失效。现在卡片状态只有一份，在中枢里：
     * 正文流与工具进度都进同一张活动卡，`finish()` 是唯一的收尾边界。
     *
     * 传输用箭头函数现取 `this.cli`，换 CLI（测试/重连）时不用重建中枢。
     */
    this.notify = createNotifyCenter({
      sendCard: async (request) => {
        const ids = await this.deliver(request.chatId, request.text, {
          title: request.title,
          status: request.status,
          template: request.template,
        });
        return ids[0];
      },
      patchCard: (request) => this.cli.patchCard(request),
      sendMedia: async ({ chatId, files }) => {
        // 走队列里的 media 项：sendItem 负责 kind/relativePath/视频封面这些细节。
        this.queue.push({ chatId, kind: 'media', files });
        await this.flushQueue(chatId);
      },
      log: (line) => this.log(line),
      editThrottleMs: this.settings.editThrottleMs,
      maxReplyChars: this.settings.maxReplyChars,
      windowChars: this.settings.streamWindowChars,
      onChange: (snapshot) => {
        // 只写镜像：外部 dsh-say.py 靠它把 agent 的主动发言并进同一张卡。
        this.#writeTurnState({
          chatId: snapshot.chatId,
          messageId: snapshot.cardId,
          text: snapshot.text,
          settled: snapshot.settled,
        });
      },
    });
    /**
     * Explicit in-chat choice made with `/enable` or `/disable`. `undefined` means
     * the user has not chosen, so the configured `autoStart` decides.
     * @type {boolean | undefined}
     */
    this.userChoice = undefined;
    /** @type {AbortController | undefined} */
    this.controller = undefined;
    /** @type {Promise<void> | undefined} */
    this.supervisor = undefined;
    this.cli = new LarkCli({
      cliPath: typeof this.config.cliPath === 'string' && this.config.cliPath ? this.config.cliPath : undefined,
      as: typeof this.config.identity === 'string' ? this.config.identity : undefined,
      profile: typeof this.config.cliProfile === 'string' ? this.config.cliProfile : undefined,
      logger: this.log,
    });
    this.stateFile = path.join(this.stateDir, 'state.json');
    /** Injected by the host: `(sessionId) => Promise<unknown>` resolving a live agent. */
    this.resolveAgent = undefined;
    /** Injected by the host: `(request) => Promise<{ accepted: true }>`. */
    this.promptSession = undefined;
    /** Injected by the host: `(address, signal) => AsyncIterable<unknown>`. */
    this.followSession = undefined;
    /** Injected by the host: `(request) => Promise<{ sessionId: string }>`. */
    this.createSession = undefined;
    /** Injected by the host: `(sessionId) => Promise<unknown>`. */
    this.cancelSession = undefined;
    /**
     * Injected by the host: 把 /compact 当 DSH 命令执行。
     * @type {((sessionId: string) => Promise<{ ok: boolean, message: string }>) | undefined}
     */
    this.compactSession = undefined;
    /** Injected by the host: `(sessionId, chatId) => void`, called whenever a chat adopts a session. */
    this.onBind = undefined;
    /**
     * Injected by the host: activate or resume a session and make sure its
     * prompt framing exists before the next turn assembles.
     * @type {((sessionId: string, chatId: string) => Promise<void>) | undefined}
     */
    this.prepareSession = undefined;
    /** Injected by the host: `() => Promise<Array<{ id: string, path: string, title: string, sessionIds: string[] }>>`. */
    this.listWorkspaces = undefined;
    /** Injected by the host: `() => Promise<Array<{ header: object, live: boolean }>>`. */
    this.listSessions = undefined;
    /** Injected by the host: `(sessionIds: string[]) => Promise<Array<{ sessionId: string, status: string, value?: { title?: { title: string } } }>>`. */
    this.readTitles = undefined;
    /** Injected by the host: `(title: string) => Promise<{ id: string, path: string } | undefined>`. */
    this.ensureWorkspace = undefined;
    /**
     * Workspace that phone-started conversations belong to. Resolved once per boot
     * by the host so those sessions show up in the desktop sidebar like any other.
     * @type {string | undefined}
     */
    this.workspaceId = undefined;
    /** @type {string | undefined} */
    this.workspaceTitle = undefined;
  }

  /** @returns {boolean} whether the channel is currently subscribed. */
  get running() {
    return this.active;
  }

  /**
   * Load durable state and start consuming events when configured to.
   *
   * The configured `autoStart` is authoritative. `state.json`'s `userChoice`
   * records the last explicit in-chat choice (`/enable`, `/disable`) and only
   * participates once the user has made one; the plugin being unloaded or
   * disabled is not a user choice about the channel.
   * @returns {Promise<void>} resolves once state is loaded; subscription continues in the background.
   */
  async start() {
    await this.loadState();
    // The stored setting is the user's decision; the composition entry is only the
    // base layer that fills this value in when the user has never changed it.
    this.settings.autoStart = this.userChoice ?? this.settings.autoStart;
    if (this.settings.autoStart) await this.subscribe();
    else this.log('[feishu] not subscribed: autoStart is off');
  }

  /**
   * Release the subscription on plugin unload.
   *
   * Deliberately does not persist a "stopped" choice: unloading a plugin is not
   * the user turning the channel off, and writing that choice here made a harmless
   * disable/enable cycle silently unsubscribe until the next manual toggle.
   * @returns {Promise<void>} resolves once the supervisor drained.
   */
  async stop() {
    this.active = false;
    this.controller?.abort();
    this.controller = undefined;
    await this.supervisor?.catch(() => {});
    this.supervisor = undefined;
    this.stopFollowers();
    // Note: `cli.dispose()` is deliberately NOT called here. The consume loop
    // already closes its child through the abort signal, and disposing the shared
    // CLI would also kill a consumer that a replacement instance had just started
    // during a plugin reload.
  }

  /** Read the channel's durable state file, tolerating a first run. */
  async loadState() {
    try {
      const raw = await readFile(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.bindings = parsed.bindings ?? {};
        this.lastChatId = parsed.lastChatId;
        this.lastSessionId = parsed.lastSessionId;
        if (typeof parsed.userChoice === 'boolean') this.userChoice = parsed.userChoice;
        // Keep the composition-seeded base for fields the stored document does not
        // name, and let the stored layer win where it does.
        this.settings = resolveSettings({ settings: { ...this.settings, ...(parsed.settings ?? {}) } });
      }
    } catch {
      /* first run */
    }
  }

  /**
   * The persisted document shape the settings API reads.
   * @returns {{ settings: ReturnType<typeof resolveSettings> }} the state view.
   */
  stateDocument() {
    return { settings: this.settings };
  }

  /**
   * Merge one validated settings patch, persist it, and return the effective values.
   *
   * `autoStart` is applied immediately rather than at the next boot: that is the
   * whole point of the switch, and leaving it for a restart would make the page look
   * inert.
   * @param {Record<string, unknown>} patch - settings to change.
   * @returns {Promise<ReturnType<typeof resolveSettings>>} the effective settings.
   */
  async applySettings(patch) {
    const before = this.settings;
    this.settings = resolveSettings({ settings: { ...this.settings, ...patch } });
    await this.saveState();
    if (this.settings.autoStart !== before.autoStart) {
      this.userChoice = this.settings.autoStart;
      if (this.settings.autoStart) await this.subscribe();
      else await this.unsubscribe();
    }
    if (this.settings.workspacePath !== before.workspacePath) {
      await this.onSettingsApplied?.(this.settings);
    }
    return this.settings;
  }

  /**
   * Record a browser-side failure in the host log.
   *
   * The page runs where a throw is invisible to the host, so an unreported failure
   * would leave no trace at all.
   * @param {string} scope - where it happened.
   * @param {string} message - error message.
   * @param {string} stack - stack trace, when the browser provided one.
   * @returns {void}
   */
  recordClientError(scope, message, stack) {
    this.log(`[feishu] client[${scope}] FAILED: ${message}`);
    if (stack) this.log(`[feishu] client[${scope}] stack: ${stack.slice(0, 2_000)}`);
  }

  /**
   * Diagnostics for the settings page: paths, subscription, workspace, catalog size.
   * @returns {Promise<object>} the report.
   */
  async diagnostics() {
    let tail = [];
    try {
      const raw = await readFile(path.join(this.stateDir, 'channel.log'), 'utf8');
      tail = raw.trim().split('\n').slice(-40);
    } catch {
      /* no log yet */
    }
    let identity;
    try {
      identity = await this.cli.whoami();
    } catch (error) {
      identity = { available: false, error: describeError(error) };
    }
    return {
      logFile: path.join(this.stateDir, 'channel.log'),
      stateFile: this.stateFile,
      running: this.active,
      workspace: this.workspaceId ? `${this.workspaceTitle} (${this.workspaceId})` : '(unresolved)',
      chats: Object.keys(this.bindings).length,
      sessions: this.lastCatalogSize ?? null,
      identity,
      pendingPrompts: [...this.interactions.entries()].map(([chatId, entry]) => ({ chatId, kind: entry.kind })),
      settings: this.settings,
      tail,
    };
  }

  /** Persist the channel's durable state, best-effort. */
  async saveState() {
    try {
      await mkdir(this.stateDir, { recursive: true });
      await writeFile(
        this.stateFile,
        `${JSON.stringify(
          {
            version: 2,
            autoStart: this.settings.autoStart,
            active: this.active,
            ...(this.userChoice === undefined ? {} : { userChoice: this.userChoice }),
            // The user-editable layer. Its presence in this document is what makes the
            // settings survive a restart; absent fields fall back to DEFAULT_SETTINGS.
            settings: this.settings,
            bindings: this.bindings,
            lastChatId: this.lastChatId,
            lastSessionId: this.lastSessionId,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    } catch (error) {
      this.log(`[feishu] could not persist state: ${String(error)}`);
    }
  }

  /**
   * Turn the subscription on without recording a user choice (boot path).
   * @returns {Promise<{ active: true }>} acknowledgement.
   */
  async subscribe() {
    if (this.active) return { active: true };
    this.active = true;
    this.controller = new AbortController();
    this.supervisor = this.consumeLoop(this.controller.signal);
    this.log('[feishu] subscribed to Feishu events');
    await this.saveState();
    return { active: true };
  }

  /**
   * Turn the subscription on and remember it as the user's choice.
   *
   * `settings.autoStart` is kept in step with the choice: the settings page renders
   * that value as its switch, so a stale `true` after an explicit stop made the page
   * contradict the channel.
   * @returns {Promise<{ active: true }>} acknowledgement.
   */
  async enable() {
    this.userChoice = true;
    this.settings.autoStart = true;
    await this.subscribe();
    await this.saveState();
    return { active: true };
  }

  /** Turn the subscription off and remember it as the user's choice. */
  async unsubscribe() {
    this.userChoice = false;
    this.settings.autoStart = false;
    this.active = false;
    this.controller?.abort();
    this.controller = undefined;
    await this.supervisor?.catch(() => {});
    this.supervisor = undefined;
    await this.saveState();
    this.log('[feishu] unsubscribed');
  }

  /**
   * Keep one event consumer alive: each bounded child is restarted, and failures
   * back off instead of spinning.
   * @param {AbortSignal} signal - channel lifetime.
   * @returns {Promise<void>} resolves when the channel stops.
   */
  async consumeLoop(signal) {
    while (!signal.aborted) {
      try {
        const iterator = this.cli.consume({
          eventKey: typeof this.config.eventKey === 'string' && this.config.eventKey ? this.config.eventKey : undefined,
          timeoutMs: CONSUMER_WINDOW_MS,
          signal,
          onReady: () => this.log('[feishu] event stream ready'),
          onDiagnostic: (line) => {
            if (/error|warn|denied|scope/iu.test(line)) this.log(`[feishu] ${line}`);
          },
        });
        for await (const event of iterator) {
          if (signal.aborted) break;
          await this.handleEvent(event);
        }
      } catch (error) {
        if (!signal.aborted) this.log(`[feishu] event stream failed: ${describeError(error)}`);
      }
      if (signal.aborted) return;
      await delay(CONSUMER_RETRY_MS, signal);
    }
  }

  /**
   * Route one `im.message.receive_v1` event.
   * @param {Record<string, unknown>} event - decoded event payload.
   * @returns {Promise<void>} resolves after routing (the agent turn continues independently).
   */
  async handleEvent(event) {
    if (String(event.type ?? '') !== 'im.message.receive_v1' && event.message_id === undefined) return;
    if (String(event.sender_type ?? 'user') !== 'user') return;
    if (event.message_type !== undefined && String(event.message_type) !== 'text') {
      const chatId = String(event.chat_id ?? '');
      const messageType = String(event.message_type);
      // 2026-12-16 新增「接收图片」：image / file 走下载→落盘→当文字交给 agent。
      // 其它类型（语音、视频、富文本等）仍然拒收，提示用户换个方式。
      if (chatId && (messageType === 'image' || messageType === 'file')) {
        await this.handleMediaEvent(
          chatId,
          messageType,
          String(event.content ?? ''),
          String(event.message_id ?? ''),
        );
        return;
      }
      if (chatId) {
        await this.deliver(chatId, '目前只处理文字和图片消息，请把内容打字发过来。');
      }
      return;
    }
    const chatId = String(event.chat_id ?? '').trim();
    const text = String(event.content ?? '').trim();
    if (!chatId || !text) return;
    if (!this.chatAllowed(chatId)) {
      this.log(`[feishu] ignoring message from unauthorized chat ${chatId}`);
      return;
    }
    this.log(`[feishu] received ${String(event.message_type ?? '?')} from ${chatId}: ${text.slice(0, 80)}`);
    this.lastChatId = chatId;
    // A pending permission prompt or question owns the next message: answering it is
    // what lets the blocked turn continue, so this runs before commands and before the
    // agent prompt path.
    if (await this.settleInteraction(chatId, text)) return;
    await this.handleInbound(chatId, text, String(event.message_id ?? ''));
  }

  /**
   * 处理一条图片/文件消息：下载到 feishu/inbox，再把「本地路径 + 提示」当文字交给 agent。
   *
   * 2026-12-16 新增。此前 handleEvent 对所有非 text 消息一律回复
   * 「目前只处理文字消息」并 return。这里放开 image / file 两种：
   * 用 lark-cli im +messages-resources-download 取回资源，落盘后把路径
   * 塞进提示交给会话（文件内容是给 agent 看，不是给用户看）。
   * @param {string} chatId - source chat.
   * @param {'image'|'file'} messageType - kind of inbound media.
   * @param {string} rawContent - the event's raw content JSON string.
   * @param {string} messageId - message id (required by the download API).
   * @returns {Promise<void>} resolves after routing.
   */
  async handleMediaEvent(chatId, messageType, rawContent, messageId) {
    if (!this.chatAllowed(chatId)) {
      this.log(`[feishu] ignoring media from unauthorized chat ${chatId}`);
      return;
    }
    let key = '';
    try {
      const parsed = JSON.parse(rawContent);
      key = String(messageType === 'image' ? parsed.image_key ?? '' : parsed.file_key ?? '');
    } catch {
      key = '';
    }
    if (!key) {
      const m = rawContent.match(/"(?:image_key|file_key)"\s*:\s*"([^"]+)"/);
      if (m) key = m[1];
    }
    if (!key) {
      // lark-cli 的 event consume 对图片把 content 预渲染成 "[Image: img_v3_xxx]"，
      // 不是 JSON；从这段文本里直接揪出资源 key。
      const m = rawContent.match(/(?:img|file)_[A-Za-z0-9_\-]+/);
      if (m) key = m[0];
    }
    if (!messageId || !key) {
      await this.deliver(chatId, `收到了 ${messageType} 消息，但解析不到资源 key（message_id=${messageId}）。`);
      this.log(`[feishu] media without key: type=${messageType} message=${messageId}`);
      return;
    }
    const home = process.env.DSH_HOME ?? '';
    const inbox = path.join(home, 'feishu', 'inbox');
    try {
      await mkdir(inbox, { recursive: true });
    } catch (error) {
      this.log(`[feishu] cannot create inbox dir: ${describeError(error)}`);
    }
    // 文件名只保留 messageId + key 的安全字符，避免路径注入；扩展名由 CLI 按 Content-Type 推断
    const safeKey = key.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 80);
    const fileName = `${messageId}_${safeKey}`;
    try {
      await this.cli.downloadMessageResource({
        messageId,
        fileKey: key,
        type: messageType,
        output: fileName,
        cwd: inbox,
      });
    } catch (error) {
      this.log(`[feishu] media download failed: ${describeError(error)}`);
      await this.deliver(chatId, `${messageType} 下载失败：${describeError(error)}`);
      return;
    }
    let actual = path.join(inbox, fileName);
    try {
      await access(actual);
    } catch {
      // CLI 可能补了扩展名（xxx.png 等）；按前缀找实际落盘名
      const entries = await readdir(inbox).catch(() => []);
      const hit = entries.find((n) => n.startsWith(fileName));
      if (hit) actual = path.join(inbox, hit);
    }
    const label = messageType === 'image' ? '图片' : '文件';
    const text = `[用户通过飞书发来一张${label}，已保存到本地：${actual}]\n请查看这个${label}并继续处理用户的请求。`;
    this.log(`[feishu] received ${messageType} from ${chatId}: ${actual}`);
    this.lastChatId = chatId;
    await this.handleInbound(chatId, text, messageId);
  }

  /**
   * Settle a pending prompt with the user's next message.
   *
   * A reply that is not a valid answer is *consumed* rather than forwarded: the turn
   * is blocked on this decision, so turning the text into another agent prompt would
   * queue work behind a prompt nobody can answer. The prompt is repeated instead, and
   * `/cancel` withdraws it.
   * @param {string} chatId - the chat that replied.
   * @param {string} text - the user's message.
   * @returns {Promise<boolean>} true when the message was consumed by a pending prompt.
   */
  async settleInteraction(chatId, text) {
    const pending = this.interactions.get(chatId);
    if (!pending) return false;
    if (text.trim() === '/cancel') {
      this.interactions.delete(chatId);
      pending.settle(undefined);
      await this.deliver(chatId, '已撤回这次询问。');
      this.log(`[feishu] interaction withdrawn: ${pending.kind}`);
      return true;
    }
    const value = pending.accept(text);
    if (value === undefined) {
      await this.deliver(chatId, `请回复上一条提示。\n\n${pending.body}`);
      this.log(`[feishu] interaction reply not understood, repeated: ${pending.kind}`);
      return true;
    }
    this.interactions.delete(chatId);
    pending.settle(value);
    this.log(`[feishu] interaction settled: ${pending.kind}`);
    return true;
  }

  /**
   * Send one prompt and wait for its answer.
   *
   * A newer prompt in the same chat replaces the older one: the user is looking at the
   * most recent question, and holding two would make a single reply ambiguous.
   * @param {string} chatId - destination chat.
   * @param {string} kind - `approval` or `question`, for logs.
   * @param {string} body - the prompt text.
   * @param {(text: string) => unknown} accept - reads a reply, returning undefined when it is not an answer.
   * @param {AbortSignal} [signal] - aborts when the harness withdraws the request.
   * @returns {Promise<unknown>} the parsed answer, or undefined when the request was withdrawn first.
   */
  async ask(chatId, kind, body, accept, signal) {
    const previous = this.interactions.get(chatId);
    if (previous) {
      this.interactions.delete(chatId);
      previous.settle(undefined);
    }
    let resolve;
    const answered = new Promise((settle) => {
      resolve = settle;
    });
    /** @type {{ kind: string, body: string, accept: (text: string) => unknown, settle: (value: unknown) => void }} */
    const entry = { kind, body, accept, settle: (value) => resolve(value) };
    this.interactions.set(chatId, entry);
    const onAbort = () => {
      if (this.interactions.get(chatId) === entry) this.interactions.delete(chatId);
      resolve(undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.deliver(chatId, body);
      this.log(`[feishu] interaction asked: ${kind} -> ${chatId}`);
      return await answered;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // Only clear our own entry: a newer prompt may already have replaced it.
      if (this.interactions.get(chatId) === entry) this.interactions.delete(chatId);
    }
  }

  /**
   * @param {string} chatId - Feishu chat id.
   * @returns {boolean} whether this chat may reach the agent.
   */
  chatAllowed(chatId) {
    // 2026-12-15：默认拒绝。社区索引复核指出：原先 allowedChatIds 为空时直接放行，
    // 任意能触达机器人的聊天/群成员都能操控会话、代答审批。
    // 允许来源 = plugin 配置的 allowedChatIds ∪ 设置页的 allowedChatIds（逗号/空白分隔）。
    // 两者都为空 → 拒绝，必须在设置里显式配置。
    const fromConfig = Array.isArray(this.config.allowedChatIds) ? this.config.allowedChatIds : [];
    const fromSettings = String(this.settings.allowedChatIds ?? '')
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const allowed = [...new Set([...fromConfig, ...fromSettings].map((item) => String(item).trim()).filter(Boolean))];
    // 2026-12-16 用户要求：群聊入站不做白名单，填 ALL（或 *）即全部放行。
    if (allowed.some((item) => /^(all|\*)$/i.test(item))) return true;
    if (allowed.length === 0) return false;
    return allowed.includes(String(chatId));
  }

  /**
   * 发布口令快速通道：命中就本地直跑 xhs_ops，不唤醒模型（0 token）。
   * 逐个 G 串行发，失败只回一行错误；每个 G 用 messageId 派生幂等键，重投不重发。
   * @param {string} chatId - Feishu chat id.
   * @param {string[]} gens - validated generation ids.
   * @param {string} messageId - source message id.
   * @returns {void}
   */
  startFastPublish(chatId, gens, messageId) {
    const home = process.env.DSH_HOME ?? '';
    const script = path.join(home, 'feishu', 'xhs_ops', 'scripts', 'run_publish_latest.ps1');
    const base = String(messageId || Date.now().toString(36)).replace(/[^A-Za-z0-9_-]/gu, '_').slice(-64) || Date.now().toString(36);
    const progressDir = path.join(home, 'feishu', 'xhs_ops', 'state', 'progress');
    this.log(`[feishu] fast-publish ${gens.join(',')} (no model turn)`);
    const previous = this.fastPublishChain ?? Promise.resolve();
    this.fastPublishChain = previous
      .then(async () => {
        await this.deliver(chatId, `收到，发布 ${gens.join('、')}（本地直跑，不进模型）…`);
        const lines = [];
        for (const gen of gens) {
          const progressFile = path.join(progressDir, `${base}-${gen}.log`);
          try {
            await mkdir(progressDir, { recursive: true });
            await writeFile(progressFile, '', 'utf8');
          } catch (error) {
            this.log(`[feishu] publish progress file unavailable for ${gen}: ${describeError(error)}`);
          }
          const shown = [];
          let cardId;
          let consumed = 0;
          let chain = Promise.resolve();
          const flushProgress = () => {
            let raw = '';
            try { raw = readFileSync(progressFile, 'utf8'); } catch { return; }
            const parts = raw.split('\n');
            if (!raw.endsWith('\n')) parts.pop();
            const all = parts.map((line) => line.replace(/\r$/u, '')).filter(Boolean);
            if (all.length <= consumed) return;
            const fresh = all.slice(consumed);
            consumed = all.length;
            chain = chain.then(async () => {
              shown.push(...fresh);
              const text = shown.join('\n').slice(-3200);
              try {
                if (!cardId) {
                  const sent = await this.cli.sendCard({ chatId, text, title: '发布进度', status: '发布中…', template: 'blue' });
                  cardId = sent?.data?.message_id ?? sent?.message_id;
                } else {
                  await this.cli.patchCard({ messageId: cardId, text, title: '发布进度', status: '发布中…', template: 'blue' });
                }
              } catch (error) {
                this.log(`[feishu] publish progress update failed for ${gen}: ${describeError(error)}`);
              }
            });
          };
          const timer = setInterval(flushProgress, 500);
          let result;
          try {
            result = await runXhsPublish(script, gen, `feishu-${base}-${gen}`, progressFile);
          } finally {
            clearInterval(timer);
            flushProgress();
            await chain;
          }
          const summaryLine = formatPublishResult(gen, result);
          lines.push(summaryLine);
          shown.push(`${result?.ok ? '✅' : '❌'} ${summaryLine}`);
          await chain;
          if (cardId) {
            try {
              await this.cli.patchCard({
                messageId: cardId, text: shown.join('\n').slice(-3200), title: '发布进度',
                status: result?.ok ? '已完成' : '未完成', template: result?.ok ? 'green' : 'red',
              });
            } catch (error) {
              this.log(`[feishu] publish progress final update failed for ${gen}: ${describeError(error)}`);
            }
          }
        }
        await this.deliver(chatId, lines.join('\n'));
      })
      .catch(async (error) => {
        this.log(`[feishu] fast-publish failed: ${describeError(error)}`);
        try {
          await this.deliver(chatId, `发布出错：${describeError(error)}`);
        } catch { /* logged above */ }
      });
  }

  /**
   * Run one inbound message: commands, session binding, prompt admission.
   * @param {string} chatId - Feishu chat id.
   * @param {string} text - message text.
   * @param {string} messageId - source message id.
   * @returns {Promise<void>} resolves after admission.
   */
  async handleInbound(chatId, text, messageId) {
    const publishCommand = parsePublishCommand(text);
    if (publishCommand) {
      this.startFastPublish(chatId, publishCommand.gens, messageId);
      return;
    }
    if (text.startsWith('/')) {
      const handled = await this.handleCommand(chatId, text);
      if (handled) return;
    }
    let binding = this.bindings[chatId];
    if (!binding || !this.resolveAgent) {
      binding = await this.createBinding(chatId);
      if (!binding) return;
    }
    binding.lastUsedAt = Date.now();
    this.lastSessionId = binding.sessionId;
    await this.saveState();
    this.log(`[feishu] inbound from ${chatId} -> session ${binding.sessionId}`);
    // 收到消息就开一张占位卡片（2026-12-13）：模型在调工具的几十秒里没有正文，
    // 不先开卡用户就干等。开卡失败不影响提问，只记日志。
    try {
      await this.notify.open(chatId);
    } catch (error) {
      this.log(`[feishu] open placeholder card failed: ${describeError(error)}`);
    }
    // Activate (or resume) the session before prompting, so the chat's prompt
    // framing is installed on the agent's scope before this turn assembles.
    try {
      await this.prepareSession?.(binding.sessionId, chatId);
    } catch (error) {
      this.log(`[feishu] session activation failed for ${binding.sessionId}: ${describeError(error)}`);
      await this.deliver(chatId, `会话没能激活：${describeError(error)}`);
      return;
    }
    this.ensureFollower(binding);
    try {
      await this.promptSession({
        requestId: `feishu-${messageId || Date.now().toString(36)}`,
        sessionId: binding.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: this.decoratePrompt(text) }],
      });
      this.log(`[feishu] prompt accepted by ${binding.sessionId}`);
    } catch (error) {
      this.log(`[feishu] prompt rejected: ${describeError(error)}`);
      await this.deliver(chatId, `消息没能送进 DSH：${describeError(error)}`);
    }
  }

  /**
   * Wrap one inbound message with the channel framing.
   *
   * The same framing also exists as a prompt section on the agent's scope, but it
   * travels here as well on purpose: a section is missing whenever the scoped agent
   * context is not available yet (an adopted conversation, a resumed session), and
   * the instruction is exactly what keeps the model from telling a phone user to
   * "open a file on the PC". Carrying it with the message makes that guarantee
   * independent of prompt-section timing.
   *
   * The text comes from the `presenceNote` setting, so the settings page edits the
   * same wording both carriers use.
   * @param {string} text - raw user text.
   * @returns {string} the prompt text.
   */
  decoratePrompt(text) {
    return buildPrompt(text, this.settings.presenceNote);
  }

  /**
   * Handle the small command vocabulary before it reaches the model.
   * @param {string} chatId - Feishu chat id.
   * @param {string} text - the raw command line.
   * @returns {Promise<boolean>} true when the command was answered here.
   */
  async handleCommand(chatId, text) {
    const [word, ...rest] = text.trim().split(/\s+/u);
    const command = word.toLowerCase();
    const argument = rest.join(' ').trim();
    if (command === '/help') {
      await this.deliver(chatId, HELP_TEXT);
      return true;
    }
    if (command === '/new') {
      const binding = await this.createBinding(chatId, argument || undefined);
      await this.deliver(chatId, binding ? `已开新对话${argument ? `「${argument}」` : ''}。` : '开新对话失败，见 DSH 日志。');
      return true;
    }
    if (command === '/current') {
      const binding = this.bindings[chatId];
      await this.deliver(
        chatId,
        binding
          ? `当前对话：${binding.title || binding.sessionId}${binding.workspace ? `\n工作区：${binding.workspace}` : ''}`
          : '还没有对话，随便说句话就开一个。',
      );
      return true;
    }
    if (command === '/list') {
      // `/list` mirrors the desktop session list: every DSH session the user can
      // see, not just the ones this channel opened.
      await this.deliver(chatId, await this.renderCatalog(20));
      return true;
    }
    if (command === '/switch') {
      if (!argument) {
        await this.deliver(chatId, '用法：/switch 序号（先发 /list 看序号）。');
        return true;
      }
      const { match, candidates } = await this.resolveSelector(argument);
      if (!match) {
        if (candidates.length > 1) {
          const names = candidates.slice(0, 8).map((row) => `· ${row.title}`).join('\n');
          await this.deliver(chatId, `匹配到多个会话，请给更具体的名字：\n${names}`);
        } else {
          await this.deliver(chatId, `没找到「${argument}」。发 /list 看看现有的会话。`);
        }
        return true;
      }
      const binding = await this.adoptSession(chatId, match);
      await this.deliver(
        chatId,
        `已切到：${binding.title || binding.sessionId}${binding.workspace ? `\n工作区：${binding.workspace}` : ''}\n现在这里发的消息会进这个会话。`,
      );
      return true;
    }
    if (command === '/cancel') {
      const binding = this.bindings[chatId];
      if (binding && this.cancelSession) {
        await this.cancelSession(binding.sessionId).catch(() => {});
        await this.deliver(chatId, '已请求中断。');
      } else {
        await this.deliver(chatId, '现在没有可中断的对话。');
      }
      return true;
    }
    if (command === '/compact') {
      // 2026-12-16：把飞书里的 /compact 当作 DSH 的真命令执行（以前会被当普通消息交给模型）。
      const binding = this.bindings[chatId];
      if (!binding) {
        await this.deliver(chatId, '这个聊天还没绑定会话，没有可压缩的上下文。');
        return true;
      }
      if (typeof this.compactSession !== 'function') {
        await this.deliver(chatId, '当前宿主没有提供上下文压缩能力。');
        return true;
      }
      await this.deliver(chatId, '正在压缩本会话的上下文，请稍等…');
      let outcome;
      try {
        outcome = await this.compactSession(binding.sessionId);
      } catch (error) {
        outcome = { ok: false, message: `压缩失败：${error instanceof Error ? error.message : String(error)}` };
      }
      await this.deliver(chatId, outcome?.message || '压缩没有返回结果。');
      return true;
    }
    if (command === '/enable') {
      await this.enable();
      await this.deliver(chatId, '已开启飞书渠道（已记住，重启后仍然开启）。');
      return true;
    }
    if (command === '/disable') {
      await this.deliver(chatId, '已关闭飞书渠道。再发 /enable 就能开回来。');
      await this.unsubscribe();
      return true;
    }
    if (command === '/diag' || command === '/status') {
      if (!this.bindings[chatId]) await this.createBinding(chatId);
      await this.deliver(chatId, await this.diagnose(chatId));
      return true;
    }
    return false;
  }

  /**
   * Exercise each stage of the pipeline for one chat and report what it actually
   * did. This deliberately runs without an agent turn, so it still answers when
   * the prompt path itself is what is broken.
   * @param {string} chatId - the chat under test.
   * @returns {Promise<string>} a human-readable report.
   */
  async diagnose(chatId) {
    const lines = [`【飞书渠道自检】${new Date().toISOString()}`];
    lines.push(`订阅中：${this.active ? '是' : '否'}　自动订阅：${this.config.autoStart !== false ? '是' : '否'}`);
    lines.push(`CLI：${this.cli.cliPath}`);
    // The workspace is the difference between a conversation the desktop can see
    // and a hidden one, so it belongs in the report.
    lines.push(`新会话工作区：${this.workspaceId ? `${this.workspaceTitle}（${this.workspaceId}）` : '（未解析！新会话会不可见）'}`);
    try {
      const catalog = await this.catalog();
      const workspaces = [...new Set(catalog.map((row) => row.workspace))];
      lines.push(`会话目录：${catalog.length} 个会话，${workspaces.length} 个工作区`);
      if (catalog.length > 0) lines.push(`最新：${catalog[0].title || catalog[0].sessionId}（${catalog[0].workspace}）`);
    } catch (error) {
      lines.push(`会话目录读取失败：${describeError(error)}`);
    }
    try {
      const who = await this.cli.whoami();
      lines.push(`身份：${String(who.identity ?? '?')} / 令牌：${String(who.tokenStatus ?? '?')} / 应用：${String(who.appId ?? '?')}`);
    } catch (error) {
      lines.push(`身份查询失败：${describeError(error)}`);
    }
    const binding = this.bindings[chatId];
    lines.push(`绑定：${binding ? binding.sessionId : '（无）'}`);
    if (!binding) {
      lines.push('下一步：直接发一句话，会自动建会话。');
      return lines.join('\n');
    }
    try {
      const agent = await this.resolveAgent?.(binding.sessionId);
      lines.push(`激活成功：${String(agent?.id ?? agent ?? '?')}`);
    } catch (error) {
      lines.push(`激活失败：${describeError(error)}`);
    }
    return lines.join('\n');
  }

  /**
   * Create the session bound to one chat.
   *
   * The session is created *inside a workspace*, never loose. A session with no
   * workspace does not appear in the desktop sidebar and cannot be reached from
   * there, which made the first version of this plugin look like it was talking to
   * something unrelated to DSH. The workspace is resolved once per boot by the host
   * and reused for every conversation the phone starts.
   * @param {string} chatId - Feishu chat id.
   * @param {string} [title] - optional human title for the chat.
   * @returns {Promise<object | undefined>} the new binding.
   */
  async createBinding(chatId, title) {
    if (!this.createSession) return undefined;
    try {
      // `workspacePath` is a setting, so a user can point new conversations at a
      // directory they actually work in. The host resolves it into a workspace id at
      // boot and again whenever the setting changes; the raw path is the fallback.
      const configuredPath = typeof this.settings.workspacePath === 'string' ? this.settings.workspacePath.trim() : '';
      const workspace = this.workspaceId
        ? { workspaceId: this.workspaceId }
        : configuredPath
          ? { cwd: configuredPath }
          : typeof this.config.workspacePath === 'string' && this.config.workspacePath
            ? { cwd: this.config.workspacePath }
            : {};
      const created = await this.createSession({ sessionId: `session-${randomId()}`, ...workspace });
      const binding = {
        chatId,
        sessionId: String(created.sessionId),
        ...(title ? { title } : {}),
        workspace: this.workspaceTitle ?? '',
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      this.bindings[chatId] = binding;
      this.lastSessionId = binding.sessionId;
      await this.saveState();
      this.log(`[feishu] bound ${chatId} -> ${binding.sessionId}`);
      const previous = this.followers.get(chatId);
      if (previous) {
        previous.abort();
        this.followers.delete(chatId);
      }
      this.onBind?.(binding.sessionId, chatId);
      return binding;
    } catch (error) {
      this.log(`[feishu] session create failed: ${describeError(error)}`);
      return undefined;
    }
  }

  /**
   * Make sure exactly one reply stream is watching a chat's session.
   * @param {{ chatId: string, sessionId: string }} binding - the chat/session pair.
   * @returns {void}
   */
  ensureFollower(binding) {
    if (!this.followSession || !this.resolveAgent) return;
    if (this.followers.has(binding.chatId)) return;
    const controller = new AbortController();
    this.followers.set(binding.chatId, controller);
    void this.followLoop(binding.chatId, binding.sessionId, controller.signal).finally(() => {
      if (this.followers.get(binding.chatId) === controller) this.followers.delete(binding.chatId);
    });
  }

  /**
   * Follow one session and relay newly committed assistant messages to the chat.
   *
   * 2026-10-28 改版：本轮回复改成「同一条消息里增量更新」。
   *
   * 旧行为：把一轮里所有 assistant 消息攒进 pending，到 20 秒定时器或 turn/end
   * 才合成一条发出去 —— 手机上一轮什么也看不到，直到整轮结束才刷出来。
   *
   * 新行为：
   *   第一条内容 → 发一条新消息，记下 message_id，当作「草稿」
   *   后续内容   → 累积成 full text，用 message_id **编辑**这条草稿
   *   turn 结束  → 再更新一次收尾（状态行变「已完成」，标题栏变绿），清空草稿
   *
   * 这样手机上能边生成边看，又不会刷出一堆碎片，也不会「实时几条 + 汇总一条」重复。
   *
   * 无定时器：每次 assistant 输出直接 patch，不再攒 20 秒批量刷新 ——
   * 批量刷新既让用户干等，又会和 turn/end 的收尾撞成两条。
   * 超长：单条消息受 maxReplyChars 限制（默认 3500 字）。草稿正文超过上限时，
   * 保留尾部最新内容并追加一句省略提示。
   * @param {string} chatId - destination chat.
   * @param {string} sessionId - session to follow.
   * @param {AbortSignal} signal - follower lifetime.
   * @returns {Promise<void>} resolves when the stream ends or aborts.
   */
  async followLoop(chatId, sessionId, signal) {
    // 2026-12-13：卡片由通知中枢统一持有（lib/notify-center.js）。
    // 这里只做两件事：把可见文本追加给中枢，turn/end 时让它收尾。
    /** 本轮累计字符数（仅用于日志）。 */
    let chars = 0;
    /** 本轮已经通过增量流过的文本（用于和随后的整块消息去重）。 */
    let streamed = '';
    /** 已经记录过的 chunk 形状（最多 8 种），避免刷屏。 */
    const probeShapes = new Set();
    /** 本轮累积的思考文本（只用于流式显示，收尾丢弃）。 */
    let thinking = '';
    /** 已经通过 text-delta 流过的块索引：block-end 不再重复整块。 */
    const streamedBlocks = new Set();
    /**
     * 本轮累计的 token 用量（2026-12-16 新增）。
     * 一轮里模型可能被调用多次（每次工具调用后都要再问一次），每条 committed 的
     * assistant/message 都带它那一次的 data.usage；逐条相加就是这轮回复的总消耗。
     * 收尾时随卡片一起清零，下一轮从 0 重新计。
     * @type {ReturnType<typeof addUsage>}
     */
    let turnUsage;

    /**
     * 追加剧真增量（`assistant-stream` 帧的 chunk）：直接拼接，不空行。
     * @param {string} delta - visible text delta.
     * @returns {void}
     */
    const streamDelta = (delta) => {
      if (!delta) return;
      streamed += delta;
      chars += delta.length;
      this.notify.appendDelta(chatId, delta);
    };

    /**
     * 追加一整块可见文本（durable 的 `assistant/message`）。
     *
     * 增量已经流过的部分不能再说一遍：`reconcile` 只返回还没说过的差值。
     * @param {string} text - full message text.
     * @returns {void}
     */
    const buffer = (text) => {
      const rest = reconcile(streamed, text);
      streamed = '';
      if (!rest.trim()) return;
      chars += rest.length;
      this.notify.appendBlock(chatId, rest);
    };

    /**
     * 收尾：中枢补写「已完成」并清空活动卡片，下一轮从新卡开始。
     * @returns {Promise<void>} resolves after the final patch.
     */
    const settle = async () => {
      await this.notify.finish(chatId);
      chars = 0;
      // finish() 的收尾 patch 已带上页脚，中枢也已清空状态；这里同步复位本轮累计。
      turnUsage = undefined;
    };

    let attempt = 0;
    while (!signal.aborted) {
      let sawFrame = false;
      try {
        await this.resolveAgent(sessionId);
        this.log(`[feishu] following session ${sessionId} for ${chatId}`);
        let boundary = 0;
        const iterator = this.followSession({ address: { kind: 'session', sessionId }, assistantStream: true }, signal);
        for await (const frame of iterator) {
          if (signal.aborted) break;
          const kind = String(frame?.type ?? '');
          if (kind === 'snapshot') {
            boundary = Number(frame.cursor ?? 0);
            continue;
          }
          // 2026-12-13：真流式。follow 打开 assistantStream 后，这里会收到
          // { type: 'assistant-stream', frame: { type: 'start'|'chunk'|'end', ... } }。
          if (kind === 'assistant-stream') {
            const streamFrame = frame.frame ?? {};
            if (streamFrame.type === 'chunk') {
              const chunk = streamFrame.chunk ?? {};
              const blockIndex = Number(chunk.index ?? -1);
              const chunkType = String(chunk.type ?? '(no type)');
              // 探针：每种不同的 chunk 形状各记一条（最多 8 种），用于扩展抽取。
              if (!probeShapes.has(chunkType) && probeShapes.size < 8) {
                probeShapes.add(chunkType);
                let shape = '';
                try {
                  shape = JSON.stringify(chunk);
                } catch {
                  shape = String(chunk);
                }
                this.log(`[feishu] chunk shape #${probeShapes.size} (${chunkType}): ${shape.slice(0, 260)}`);
              }
              if (chunkType === 'text-delta') {
                // 正文增量：唯一的内容来源。记下这个块已经流过，block-end 不再重复一遍。
                streamedBlocks.add(blockIndex);
                streamDelta(chunkText(chunk));
              } else if (chunkType === 'reasoning-delta') {
                // 思考增量：作为当前段显示（用户要看到模型在想什么），正文一来就被替换。
                streamedBlocks.add(blockIndex);
                thinking += chunkReasoning(chunk);
                this.notify.setThinking(chatId, thinking);
              } else if (chunkType === 'block-end') {
                // 2026-12-13 修重复：block-end 带的是整块文本，若该块的 delta 已经流式发过，
                // 再来一次就会让卡片出现「同一段内容两遍」（上一轮 chars 9692 就是这么来的）。
                const block = chunk.block;
                if (block && block.type === 'text' && !streamedBlocks.has(blockIndex)) {
                  streamDelta(String(block.text ?? ''));
                }
              }
            }
            continue;
          }
          if (kind !== 'event') continue;
          sawFrame = true;
          const event = frame.event;
          if (!event || Number(event.seq ?? 0) <= boundary) continue;
          const type = String(event.type ?? '');
          if (type === 'assistant/message') {
            // 每条 assistant/message 都是一次模型调用的产物，带 usage；只调工具、不出正文的那几步也要计入。
            const nextUsage = addUsage(turnUsage, event.data?.usage);
            if (nextUsage !== turnUsage) {
              turnUsage = nextUsage;
              this.notify.setUsage(chatId, turnUsage);
            }
            const text = assistantText(event);
            if (text.trim()) buffer(text);
            continue;
          }
          if (type === 'turn/end') {
            this.log(`[feishu] turn ${String(event.data?.turn ?? '?')} ended; settling card (${chars} chars)`);
            await settle();
          }
        }
        await settle();
        attempt = 0;
      } catch (error) {
        if (signal.aborted) return;
        attempt += 1;
        this.log(`[feishu] reply stream for ${sessionId} failed: ${describeError(error)}`);
        await delay(Math.min(CONSUMER_RETRY_MS * attempt, 30_000), signal);
        continue;
      }
      if (signal.aborted) return;
      if (!sawFrame) {
        // The stream closed cleanly without ever delivering a frame. The session
        // may have been disposed or the address may no longer be followable, so
        // retrying would spin forever. Leave the follower runnable: `ensureFollower`
        // starts a fresh one when this session is next used.
        this.log(`[feishu] reply stream for ${sessionId} closed without delivering anything; not retrying`);
        return;
      }
      this.log(`[feishu] reply stream for ${sessionId} closed; reattaching`);
      // Reattach once the session settles.
      await delay(this.settings.settleMs, signal);
      if (!this.bindings[chatId] || this.bindings[chatId].sessionId !== sessionId) return;
    }
  }

  /** Drop every follower, used when the channel stops. */
  stopFollowers() {
    for (const controller of this.followers.values()) controller.abort();
    this.followers.clear();
  }

  /**
   * Adopt the workspace that phone-started conversations belong to.
   *
   * Called once per boot by the host. A session created without a workspace never
   * appears in the desktop sidebar, which is exactly the defect this fixes.
   * @param {(title: string) => Promise<{ id: string, title: string } | undefined>} ensure - host resolver.
   * @returns {Promise<void>} resolves once the workspace is known.
   */
  async useWorkspace(ensure) {
    try {
      const workspace = await ensure('飞书会话');
      if (!workspace) {
        this.log('[feishu] no workspace available; new conversations will be created without one');
        return;
      }
      this.workspaceId = String(workspace.id);
      this.workspaceTitle = String(workspace.title ?? '飞书会话');
      this.log(`[feishu] workspace ${this.workspaceId} (${this.workspaceTitle})`);
    } catch (error) {
      this.log(`[feishu] workspace resolution failed: ${describeError(error)}`);
    }
  }

  /**
   * Enumerate every DSH session the user can see, newest first.
   *
   * Feishu must be able to join conversations that already exist — including ones
   * started in another channel or in the desktop UI — so this catalog is built from
   * the workspace registry plus the session corpus, not from this channel's own
   * bindings. A session whose title read fails is listed by its id, never dropped.
   * @returns {Promise<Array<{ sessionId: string, title: string, workspace: string, cwd: string, createdAt: number, live: boolean }>>} the catalog.
   */
  async catalog() {
    if (!this.listWorkspaces || !this.listSessions) return [];
    /**
     * Read one source that may be synchronous or asynchronous, and may throw
     * either way. `workspaceRegistry.list()` is synchronous and
     * `sessionQuery.listSessions()` is not; calling `.catch` on the synchronous
     * array threw `this.listWorkspaces(...).catch is not a function`, and the
     * throwing path is contained here so a broken backend degrades to an empty
     * catalog instead of breaking `/list`.
     * @param {() => unknown} read - the source call.
     * @returns {Promise<unknown[]>} the value, or an empty array.
     */
    const read = async (readSource) => {
      try {
        const value = await readSource();
        return Array.isArray(value) ? value : [];
      } catch {
        return [];
      }
    };
    const workspaces = await read(this.listWorkspaces);
    const records = await read(this.listSessions);
    /** @type {Map<string, { workspace: string, cwd: string }>} */
    const owner = new Map();
    for (const workspace of workspaces) {
      for (const sessionId of workspace.sessionIds ?? []) {
        owner.set(String(sessionId), { workspace: String(workspace.title ?? ''), cwd: String(workspace.path ?? '') });
      }
    }
    const rows = records.map((record) => {
      const sessionId = String(record?.header?.id ?? '');
      const holder = owner.get(sessionId);
      return {
        sessionId,
        title: '',
        workspace: holder?.workspace ?? '（未归入工作区）',
        cwd: holder?.cwd ?? String(record?.header?.cwd ?? ''),
        createdAt: Number(record?.header?.createdAt ?? 0),
        live: Boolean(record?.live),
      };
    });
    if (this.readTitles && rows.length > 0) {
      const titles = await this.readTitles(rows.map((row) => row.sessionId)).catch(() => []);
      const byId = new Map(rows.map((row) => [row.sessionId, row]));
      for (const entry of titles ?? []) {
        const row = byId.get(String(entry?.sessionId ?? ''));
        if (row && entry?.status === 'fulfilled') row.title = String(entry.value?.title?.title ?? '');
      }
    }
    rows.sort((a, b) => b.createdAt - a.createdAt);
    // Remembered for the diagnostics payload, so the settings page can show a count
    // without re-running the catalog read.
    this.lastCatalogSize = rows.length;
    return rows;
  }

  /**
   * The catalog as flat rows with their 1-based index.
   *
   * This is the shape both the `list_dsh_sessions` tool and the settings page's
   * refresh action use, so the index the model echoes back matches the index the page
   * shows.
   * @returns {Promise<Array<{ index: number, sessionId: string, title: string, workspace: string, live: boolean }>>} compact rows.
   */
  async catalogRows() {
    const catalog = await this.catalog();
    return catalog.map((row, index) => ({
      index: index + 1,
      sessionId: row.sessionId,
      title: row.title || '(无标题)',
      workspace: row.workspace,
      live: row.live,
    }));
  }

  /**
   * Resolve a `/list`-style selector to one catalog row.
   *
   * Accepts a 1-based index, an exact session id, or a title substring, so a
   * request like "switch to the conversation about the quarterly report" is
   * satisfied from the phone without the model ever knowing a session id.
   * @param {string} selector - user-supplied selector.
   * @returns {Promise<{ match?: object, candidates: object[] }>} the unique match, or the ambiguity set.
   */
  async resolveSelector(selector) {
    const catalog = await this.catalog();
    const needle = String(selector ?? '').trim();
    if (!needle) return { candidates: catalog };
    const index = Number.parseInt(needle, 10);
    if (String(index) === needle && index >= 1 && index <= catalog.length) {
      return { match: catalog[index - 1], candidates: [] };
    }
    const byId = catalog.find((row) => row.sessionId === needle);
    if (byId) return { match: byId, candidates: [] };
    const lowered = needle.toLowerCase();
    const byTitle = catalog.filter((row) => row.title && row.title.toLowerCase().includes(lowered));
    if (byTitle.length === 1) return { match: byTitle[0], candidates: [] };
    return { candidates: byTitle };
  }

  /**
   * Bind one chat to an existing DSH session and start relaying its replies.
   * @param {string} chatId - Feishu chat id.
   * @param {{ sessionId: string, title?: string, workspace?: string }} row - catalog row to join.
   * @returns {Promise<object>} the adopted binding.
   */
  async adoptSession(chatId, row) {
    const previous = this.followers.get(chatId);
    if (previous) {
      previous.abort();
      this.followers.delete(chatId);
    }
    const binding = {
      chatId,
      sessionId: String(row.sessionId),
      title: String(row.title || ''),
      workspace: String(row.workspace || ''),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.bindings[chatId] = binding;
    this.lastSessionId = binding.sessionId;
    await this.saveState();
    this.log(`[feishu] adopted ${binding.sessionId} (${binding.workspace}) for ${chatId}`);
    // Activate BEFORE installing the framing: a cold session has no scoped agent
    // context yet, and installing first logged
    // "no scoped context for session …; channel framing not installed" and left the
    // adopted conversation without the [渠道：飞书] framing. Activation is what
    // publishes the agent (and fires `agent/created`, which also installs it).
    try {
      await this.prepareSession?.(binding.sessionId, chatId);
    } catch (error) {
      this.log(`[feishu] could not activate adopted session ${binding.sessionId}: ${describeError(error)}`);
    }
    this.onBind?.(binding.sessionId, chatId);
    this.ensureFollower(binding);
    return binding;
  }

  /**
   * Render the `/list` reply, grouped by workspace.
   * @param {number} [limit] - how many rows to show.
   * @returns {Promise<string>} a phone-readable listing.
   */
  async renderCatalog(limit = 20) {
    const catalog = await this.catalog();
    if (catalog.length === 0) return '读不到会话列表（workspace / session 服务不可用）。';
    const shown = catalog.slice(0, limit);
    const lines = [`【DSH 会话 · 最近 ${shown.length}/${catalog.length} 个】`];
    let lastWorkspace;
    shown.forEach((row, index) => {
      if (row.workspace !== lastWorkspace) {
        lines.push(`\n▸ ${row.workspace}`);
        lastWorkspace = row.workspace;
      }
      lines.push(`${index + 1}. ${row.title || row.sessionId}${row.live ? ' ●' : ''}`);
    });
    lines.push('\n发 /switch 序号 就能接上某个会话（● = 正在运行）。');
    return lines.join('\n');
  }

  /**
   * 让 agent 主动说的话，落进「本轮的同一张卡片」。
   *
   * 2026-10-28 新增。存在的理由：渠道每轮会自动把 agent 正文发成卡片，
   * 如果 agent 再用工具或 lark-cli 发一遍文字，用户会收到两张一样的卡片。
   * 但完全禁掉主动发送也不行 —— 长任务中途 agent 就没法汇报进度了。
   *
   * 做法：读 current-turn.json 拿本轮的 messageId，
   *   · 有 → patch 同一张卡片，内容追加在插件已写的内容后面
   *   · 没有（本轮还没发过卡片 / 文件丢失）→ 老老实实新建一条卡片
   * 两种情况都把最新全文写回状态文件，避免插件下一次 patch 时把这段话冲掉。
   * @param {string} chatId - destination chat.
   * @param {string} text - what the agent wants to say.
   * @returns {Promise<{ delivered: boolean, detail: string }>} outcome for the tool result.
   */
  async deliverToTurnCard(chatId, text) {
    // 2026-12-13：不再读 current-turn.json 猜「本轮有没有卡」——那是两个写入者时代的做法。
    // 现在请求直接交给通知中枢，由它决定并进活动卡还是新建，我们只等结果。
    const result = await this.notify.post(chatId, text);
    this.log(`[feishu] progress handed to notify-center: ${result.detail}`);
    return result;
  }

  /**
   * 读回 current-turn.json。与 {@link #writeTurnState} 用同一路径规则。
   * @returns {Promise<Record<string, any> | undefined>} parsed state, or undefined when absent.
   */
  async #readTurnState() {
    const home = process.env.DSH_HOME;
    if (!home) return undefined;
    try {
      const raw = await readFile(path.join(home, 'feishu', 'current-turn.json'), 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Queue one outbound text message for a chat.
   * @param {string} chatId - destination chat.
   * @param {string} text - message body.
   * @returns {Promise<string[]>} message ids of the chunks sent, in order.
   */
  async deliver(chatId, text, cardMeta = undefined) {
    const chunks = splitMessage(text, this.settings.maxReplyChars);
    if (chunks.length === 0) return [];
    for (const chunk of chunks) {
      this.queue.push({ chatId, kind: 'text', text: chunk, cardMeta });
    }
    return await this.flushQueue(chatId);
  }

  /**
   * Queue files (with optional caption) for a chat.
   * @param {string} chatId - destination chat.
   * @param {{ text?: string, files?: readonly string[], cwd?: string }} request - delivery request.
   * @returns {Promise<{ delivered: string[] }>} names actually delivered.
   */
  async deliverFiles(chatId, request) {
    const staged = [];
    for (const file of request.files ?? []) {
      try {
        staged.push(await stageFile(file, this.stagingDir, { cwd: request.cwd }));
      } catch (error) {
        this.log(`[feishu] cannot send ${file}: ${describeError(error)}`);
        this.queue.push({ chatId, kind: 'text', text: `没能发送 ${file}：${describeError(error)}` });
      }
    }
    if (staged.length === 0 && !request.text) {
      await this.flushQueue(chatId);
      return { delivered: [] };
    }
    // 2026-12-13：配文并进活动卡片，文件本身单独一条（飞书不能把附件塞进卡片正文）。
    // 两条都交给通知中枢，避免「一行文字 + 一张附件卡」分家。
    await this.notify.media(chatId, { files: staged, text: request.text });
    return { delivered: staged.map((item) => item.name) };
  }

  /**
   * Ensure one outbound drain runs per chat and wait for it.
   * @param {string} chatId - chat whose queue to drain.
   * @returns {Promise<string[]>} message ids of the text items this drain sent, in order.
   */
  async flushQueue(chatId) {
    const running = this.outbound.get(chatId);
    if (running) {
      await running;
      return [];
    }
    /** @type {string[]} */
    const sentIds = [];
    const drain = (async () => {
      for (;;) {
        const index = this.queue.findIndex((item) => item.chatId === chatId);
        if (index < 0) return;
        const item = this.queue.splice(index, 1)[0];
        try {
          const id = await this.sendItem(item);
          if (id) sentIds.push(id);
        } catch (error) {
          this.log(`[feishu] send failed: ${describeError(error)}`);
        }
      }
    })();
    this.outbound.set(chatId, drain);
    try {
      await drain;
      return sentIds;
    } finally {
      if (this.outbound.get(chatId) === drain) this.outbound.delete(chatId);
    }
  }

  /**
   * 把「当前这一轮」的卡片信息写到共享文件，供 agent 侧的 dsh-say 读取。
   *
   * 为什么需要它：agent 有时想主动说话（进度、结论、补充说明）。如果它直接
   * 调 lark-cli 发消息，就会多出一条独立消息，和插件那张卡片分家 —— 用户看到
   * 两份内容，而且 lark-cli 那一路不做 Markdown 处理。写了这个文件之后，
   * agent 可以用 `python D:\Program\DSH\home\feishu\dsh-say.py "内容"` 追加到
   * 同一张卡片上，两边就共用同一个 message_id 了。
   *
   * 写失败只记日志，绝不影响已经发出去的消息。
   * @param {{ chatId: string, messageId?: string, text: string, settled: boolean }} state - turn snapshot.
   * @returns {void}
   */
  #writeTurnState(state) {
    // 与 D:\Program\DSH\home\feishu\dsh-say.py 里 STATE_PATH 保持一致。
    // 用 DSH_HOME 环境变量定位，避免把绝对路径写死两处。
    const home = process.env.DSH_HOME;
    if (!home) return;
    const target = path.join(home, 'feishu', 'current-turn.json');
    const payload = {
      chatId: state.chatId,
      messageId: state.messageId ?? null,
      text: state.text,
      settled: state.settled,
      updatedAt: new Date().toISOString(),
    };
    void writeFile(target, JSON.stringify(payload, null, 1), 'utf8').catch((error) => {
      this.log(`[feishu] cannot write current-turn.json: ${describeError(error)}`);
    });
  }

  /**
   * Perform one outbound send.
   * @param {{ chatId: string, kind: 'text'|'media', text?: string, files?: readonly { relativePath: string, cwd: string, kind: string, name: string }[] }} item - queued item.
   * @returns {Promise<string | undefined>} the sent message id when known (text only), else undefined.
   */
  async sendItem(item) {
    if (item.kind === 'text') {
      // 2026-10-28：文本改发交互卡片，后续用 patchCard 原地更新，
      // 让「本轮回复持续增长」在手机上呈现为同一张卡片变长。
      const meta = /** @type {{ title?: string, status?: string, template?: string } | undefined} */ (item.cardMeta);
      const result = await this.cli.sendCard({
        chatId: item.chatId,
        text: item.text ?? '',
        title: meta?.title,
        status: meta?.status,
        template: meta?.template,
      });
      const data = /** @type {{ data?: { message_id?: unknown } }} */ (result);
      const id = data?.data?.message_id;
      return typeof id === 'string' ? id : undefined;
    }
    const files = item.files ?? [];
    if (files.length === 0) {
      if (item.text) await this.cli.sendText({ chatId: item.chatId, text: item.text });
      return undefined;
    }
    for (const [index, file] of files.entries()) {
      // 2026-10-28 修正（实测得出）：飞书不接受「图片/视频 + 文字」同一条消息。
      //   --image / --video 与 --text / --markdown 互斥；
      //   --attachment 只认上传后的 file_xxx，本地路径直接报
      //   "key must be a file/folder key"。所以文字先单独发一条，再发媒体。
      if (index === 0 && item.text) {
        await this.cli.sendText({ chatId: item.chatId, text: item.text });
      }
      await this.cli.sendMedia({
        chatId: item.chatId,
        kind: /** @type {'image'|'file'|'video'|'audio'} */ (file.kind),
        relativePath: file.relativePath,
        cwd: file.cwd,
        // 视频必须配封面；用一张固定的「视频」占位图，免去每次抽帧和 ffmpeg 依赖。
        videoCoverRelativePath: file.kind === 'video' ? await this.#videoCoverIn(file.cwd) : undefined,
      });
    }
    return undefined;
  }

  /**
   * 确保视频封面图存在于媒体所在目录，并返回其相对文件名。
   *
   * 飞书要求 --video 必须配 --video-cover，且两者都只能是 cwd 下的相对路径。
   * 这里用一张固定占位图（深色底 +「视频」二字），比每次用 ffmpeg 抽帧稳，
   * 也不必依赖 ffmpeg 装在哪。
   * @param {string} cwd - the staging directory the media was copied into.
   * @returns {Promise<string>} file name of the cover inside `cwd`.
   */
  async #videoCoverIn(cwd) {
    const name = 'video-cover.png';
    const target = path.join(cwd, name);
    try {
      await access(target);
      return name;
    } catch {
      const source = path.join(process.env.DSH_HOME ?? '', 'feishu', name);
      await copyFile(source, target);
      return name;
    }
  }

  /**
   * Resolve the chat a sending agent belongs to.
   *
   * STRICT by default: a chat is returned only when the calling agent's session is
   * the session that chat is bound to. There is deliberately no "most recent
   * binding" fallback — with more than one channel installed, a fallback turns any
   * unrelated session's output into a message on whichever chat happened to be
   * touched last. When the caller has no binding, the tool reports that rather than
   * guessing, because a wrong recipient is worse than a refused send.
   *
   * `allowCrossSessionNotify` relaxes this on purpose, and only to the unambiguous
   * case: exactly one Feishu chat is bound, so "the Feishu conversation" has one
   * meaning. It never picks among several.
   * @param {{ id?: string }} [agent] - the calling agent.
   * @returns {string | undefined} the bound chat id, or undefined when the caller is not bound.
   */
  chatForAgent(agent) {
    const sessionId = agent?.id ? String(agent.id) : undefined;
    if (!sessionId) return undefined;
    // Permission prompts must resolve to the chat bound to the *session* that asked,
    // never through the cross-session relaxation: granting a permission on a chat that
    // merely happens to be the only one bound would answer for a different agent.
    const bound = this.chatForSession(sessionId);
    if (bound) return bound;
    const chats = Object.keys(this.bindings);
    if (this.settings.allowCrossSessionNotify && this.singleChatFallback() && chats.length === 1) {
      return chats[0];
    }
    return undefined;
  }

  /**
   * The chat a session is bound to, by exact session identity.
   * @param {string} sessionId - session to look up.
   * @returns {string | undefined} the chat id, or undefined when no chat is bound to it.
   */
  chatForSession(sessionId) {
    const wanted = String(sessionId ?? '');
    if (!wanted) return undefined;
    for (const binding of Object.values(this.bindings)) {
      if (binding.sessionId === wanted) return binding.chatId;
    }
    return undefined;
  }

  /**
   * Whether the single-chat relaxation is enabled. Extracted so the tool's refusal
   * message can explain the exact switch that would permit the send.
   * @returns {boolean} true when `allowCrossSessionNotify` is on.
   */
  singleChatFallback() {
    return this.settings.allowCrossSessionNotify === true;
  }

  /**
   * The prompt section contributed to a Feishu-bound agent.
   * @param {string} chatId - the chat whose persona applies.
   * @returns {{ name: string, order: number, text: string }} section input.
   */
  personaSection(chatId) {
    const binding = this.bindings[chatId];
    return {
      name: 'deployment:persona-prefix',
      order: 0,
      text: channelPersona({ chatTitle: binding?.title, note: this.settings.presenceNote }),
    };
  }

  /**
   * @param {{ agent?: { id?: string } }} [exec] - a tool execution context.
   * @returns {string | undefined} the chat a tool call should send to.
   */
  resolveTarget(exec) {
    return this.chatForAgent(exec?.agent);
  }

  /** @returns {Promise<Record<string, unknown>>} a status snapshot for diagnostics. */
  /**
   * Local channel status for the settings page.
   *
   * Deliberately performs no subprocess work: `lark-cli whoami` is a process spawn,
   * and the page polls status on open. The identity probe lives in `diagnostics()`,
   * which the page asks for explicitly.
   * @returns {Promise<object>} the status view.
   */
  async status() {
    return {
      active: this.active,
      userChoice: this.userChoice ?? null,
      cliPath: this.cli.cliPath,
      workspace: this.workspaceId ? { id: this.workspaceId, title: this.workspaceTitle } : null,
      chats: Object.keys(this.bindings).length,
      bindings: Object.values(this.bindings).map((binding) => ({
        chatId: binding.chatId,
        title: binding.title || '',
        workspace: binding.workspace || '',
        sessionId: binding.sessionId,
      })),
      lastChatId: this.lastChatId,
      queue: this.queue.length,
      sessions: this.lastCatalogSize ?? null,
      // A pending prompt means a turn is blocked waiting for the phone. Surfacing the
      // count is what makes "the agent is stuck" diagnosable from the settings page.
      pendingPrompts: [...this.interactions.entries()].map(([chatId, entry]) => ({ chatId, kind: entry.kind })),
      settings: this.settings,
    };
  }
}

/**
 * Concatenate the visible text of one committed assistant message.
 * @param {{ data?: { message?: { content?: unknown } } }} event - a `assistant/message` event.
 * @returns {string} joined text blocks.
 */
export function assistantText(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * @param {number} ms - delay length.
 * @param {AbortSignal} [signal] - cancels the wait.
 * @returns {Promise<void>} resolves after the delay or on abort.
 */
export function delay(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @returns {string} a lowercase unique id fragment.
 */
export function randomId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {unknown} error - any thrown value.
 * @returns {string} a one-line description.
 */
export function describeError(error) {
  if (error instanceof LarkCliError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

export { describeDelivery };
