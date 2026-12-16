/**
 * Thin, dependency-free wrapper around the `lark-cli` executable.
 *
 * Two directions are needed by the channel:
 *   - outbound: one-shot `lark-cli im +messages-send` invocations;
 *   - inbound: a long-lived `lark-cli event consume im.message.receive_v1`
 *     child whose stdout is NDJSON, one event per line, and whose stderr emits a
 *     fixed `[event] ready event_key=...` marker once the subscription is live.
 *
 * The CLI itself owns app credentials, tokens and the local event-bus daemon, so
 * nothing secret ever reaches this plugin.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Identity used for both directions unless a caller overrides it. */
export const DEFAULT_AS = 'bot';

/** Event key the channel subscribes to. */
export const MESSAGE_EVENT = 'im.message.receive_v1';

/** Where npm-global installs live on this machine, used only as a last resort. */
const FALLBACK_BIN_DIRS = [
  path.join(process.env.DSH_HOME ?? path.join(homedir(), '.dsh'), '..', 'npm-global'),
  'D:\\Program\\DSH\\npm-global',
];

/**
 * Resolve the CLI executable without relying on PATH inheritance.
 *
 * The published npm package ships a native binary at `bin/lark-cli.exe` (Windows)
 * or `bin/lark-cli`, plus an npm shim. Spawning the native binary directly avoids
 * `.cmd`/shell quoting entirely, which matters because agent-produced text is an
 * argument here.
 * @returns absolute path of an existing executable.
 */
export function resolveCliPath() {
  if (process.env.DSH_FEISHU_CLI && existsSync(process.env.DSH_FEISHU_CLI)) {
    return process.env.DSH_FEISHU_CLI;
  }
  const exeNames = process.platform === 'win32' ? ['lark-cli.exe'] : ['lark-cli'];
  const candidates = [];
  for (const base of FALLBACK_BIN_DIRS) {
    if (!base) continue;
    const root = path.resolve(base);
    candidates.push(path.join(root, 'node_modules', '@larksuite', 'cli', 'bin'));
  }
  for (const dir of candidates) {
    for (const name of exeNames) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return exeNames[0];
}

/** Raised when the CLI reports a structured failure. */
export class LarkCliError extends Error {
  /**
   * @param {string} message - human-readable summary.
   * @param {{ code?: number|null, stderr?: string, envelope?: unknown }} [detail] - process and envelope detail.
   */
  constructor(message, detail = {}) {
    super(message);
    this.name = 'LarkCliError';
    this.code = detail.code ?? null;
    this.stderr = detail.stderr ?? '';
    this.envelope = detail.envelope ?? null;
  }
}

/**
 * Parse a CLI stdout payload into JSON, tolerating leading noise.
 * @param {string} text - raw stdout.
 * @returns {unknown} parsed value, or `undefined` when it is not JSON.
 */
export function parseJsonOutput(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to the noisy-output paths */
  }
  // NDJSON: the payload is the last line when the CLI also logged diagnostics.
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trim();
  if (lastLine && lastLine !== trimmed) {
    try {
      return JSON.parse(lastLine);
    } catch {
      /* not the payload */
    }
  }
  // Leading notice noise: try each plausible envelope start, earliest first.
  const starts = [trimmed.indexOf('{'), trimmed.indexOf('[')]
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  for (const start of starts) {
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      /* try the next candidate */
    }
  }
  return undefined;
}

/** The `lark-cli` command surface this channel uses. */
export class LarkCli {
  /**
   * @param {{ cliPath?: string, as?: string, profile?: string, logger?: (line: string) => void }} [options] - CLI location and identity.
   */
  constructor(options = {}) {
    this.cliPath = options.cliPath || resolveCliPath();
    this.as = options.as || DEFAULT_AS;
    this.profile = options.profile || '';
    this.log = options.logger ?? (() => {});
    /** @type {Set<import('node:child_process').ChildProcess>} */
    this.children = new Set();
  }

  /**
   * Build the shared argv prefix (`--profile`, when configured).
   * @returns {string[]} argv prefix.
   */
  baseArgs() {
    return this.profile ? ['--profile', this.profile] : [];
  }

  /**
   * Run one bounded CLI call.
   * @param {string[]} args - argv after the executable.
   * @param {{ timeoutMs?: number, cwd?: string, input?: string }} [options] - bounds for the call.
   * @returns {Promise<{ stdout: string, stderr: string, envelope: unknown }>} captured streams and parsed JSON envelope.
   */
  run(args, options = {}) {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const argv = [...this.baseArgs(), ...args];
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.cliPath, argv, {
          cwd: options.cwd,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new LarkCliError(`could not start lark-cli: ${String(error)}`));
        return;
      }
      this.children.add(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        reject(new LarkCliError(`lark-cli ${args[0] ?? ''} timed out after ${timeoutMs}ms`, { stderr }));
      }, timeoutMs);
      child.stdout?.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        reject(new LarkCliError(`lark-cli failed to start: ${String(error)}`));
      });
      child.on('close', (code) => {
        this.children.delete(child);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const envelope = parseJsonOutput(stdout);
        if (code === 0 && envelope && envelope.ok === false) {
          reject(
            new LarkCliError(String(envelope.error?.message ?? 'lark-cli reported failure'), {
              code,
              stderr,
              envelope,
            }),
          );
          return;
        }
        if (code !== 0) {
          const detail = String(envelope?.error?.message ?? stderr.trim() ?? '').slice(0, 600);
          reject(new LarkCliError(`lark-cli exited with code ${code}${detail ? `: ${detail}` : ''}`, { code, stderr, envelope }));
          return;
        }
        resolve({ stdout, stderr, envelope });
      });
      if (options.input !== undefined && child.stdin) {
        child.stdin.end(options.input);
      } else {
        child.stdin?.end();
      }
    });
  }

  /**
   * Report the effective identity, so a settings page or `/diag` can show whether
   * the CLI is configured and which app it is bound to.
   *
   * `whoami` accepts no output-format flag in CLI 1.0.95, so this must not pass
   * one; the failure is returned as data because callers treat it as diagnostic.
   * @returns {Promise<Record<string, unknown>>} the CLI's `whoami` JSON, or an error view.
   */
  async whoami() {
    const { envelope } = await this.run(['whoami'], { timeoutMs: 20_000 });
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * 扫码创建专属飞书应用（2026-12-16 新增，向其他飞书插件看齐）。
   *
   * 后台跑 `lark-cli config init --new`：CLI 会打印一个验证链接
   * （形如 https://open.feishu.cn/page/cli?user_code=...），并在用户于手机/浏览器
   * 确认前一直阻塞；成功后 CLI 自己把凭据写进本机配置。
   * @returns {Promise<{ status: string, url?: string, error?: string, elapsedMs?: number }>} 当前状态快照。
   */
  beginAppRegistration() {
    if (this.registration && this.registration.status === 'pending') {
      return this.registration.promise ?? Promise.resolve(this.registrationSnapshot());
    }
    const state = { status: 'pending', url: '', error: '', startedAt: Date.now(), promise: null };
    this.registration = state;
    const argv = [...this.baseArgs(), 'config', 'init', '--new'];
    let child;
    try {
      child = spawn(this.cliPath, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      state.status = 'failed';
      state.error = String(error);
      return Promise.resolve(this.registrationSnapshot());
    }
    this.children.add(child);
    let buffer = '';
    let urlResolved = false;
    state.promise = new Promise((resolve) => {
      const finish = (status, error) => {
        if (state.status === 'done' || state.status === 'failed') return;
        state.status = status;
        if (error) state.error = error;
        resolve(this.registrationSnapshot());
      };
      const onData = (chunk) => {
        buffer += String(chunk);
        if (urlResolved) return;
        const clean = buffer.replace(/\x1b\[[0-9;]*m/g, '');
        const m = clean.match(/https?:\/\/[^\s"'<>]+/);
        if (m) {
          urlResolved = true;
          state.url = m[0];
          resolve(this.registrationSnapshot());
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (error) => {
        this.children.delete(child);
        finish('failed', String(error));
      });
      child.on('close', (code) => {
        this.children.delete(child);
        if (code === 0) finish('done');
        else finish('failed', `lark-cli config init 退出码 ${code}`);
      });
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
    });
    return state.promise;
  }

  /**
   * 扫码创建流程的当前状态（轮询用）。
   * @returns {{ status: string, url?: string, error?: string, elapsedMs?: number }} snapshot.
   */
  registrationSnapshot() {
    if (!this.registration) return { status: 'idle' };
    const { status, url, error, startedAt } = this.registration;
    return { status, url, error, elapsedMs: Date.now() - startedAt };
  }

  /**
   * 把一段纯文本包成飞书自定义卡片（interactive）的 JSON 字符串。
   *
   * 2026-10-28 改版：原来发 `--text`（纯文本气泡），一轮里的内容要么攒到最后
   * 才出现，要么被拆成一堆碎片。改成卡片后可以用 messages.patch 更新**同一张**
   * 已发出的卡片，于是「本轮回复在一条消息里慢慢变长」。
   *
   * 卡片结构（自定义模板，不是 plain div）：
   *   header  蓝色标题栏 —— 手机上一眼能认出这是哪一轮的回复
   *   hr      分割线
   *   div     正文（plain_text，已转义）
   *   note    底部状态行 —— 「生成中…」/ 完成时间，让用户知道是否还在写
   *
   * 约束（来自飞书文档）：
   *   - patch 只接受 interactive 类型；
   *   - content 必须 ≤ 30 KB，按 UTF-8 字节数估算，超限保留尾部；
   *   - 文本里的 < > & 必须转义，否则会被当成 HTML 标签解析。
   * @param {string} text - 已转成纯文本的正文（markdown 标记应当已被处理）。
   * @param {{ title?: string, status?: string, template?: string }} [meta] - 标题、底部状态、标题栏颜色。
   * @returns {string} JSON string for --content.
   */
  static cardContent(text, meta = {}) {
    const LIMIT_BYTES = 24 * 1024; // 结构本身 + note 预留余量，远低于 30KB 上限
    const escape = (s) =>
      String(s).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

    let body = String(text ?? '');
    if (Buffer.byteLength(body, 'utf8') > LIMIT_BYTES) {
      // 超限时保留尾部：最新的内容比最早的重要
      const keepChars = Math.floor(LIMIT_BYTES / 3);
      const tail = body.slice(-keepChars);
      body = `……（前略）\n\n${tail}`;
      if (Buffer.byteLength(body, 'utf8') > LIMIT_BYTES) body = tail.slice(-keepChars);
    }

    const title = escape(meta.title ?? '回复');
    const status = escape(meta.status ?? '');
    const template = meta.template ?? 'blue';

    /** @type {Record<string, unknown>[]} */
    const elements = [
      { tag: 'hr' },
      {
        tag: 'div',
        text: { tag: 'plain_text', content: escape(body) },
      },
    ];
    if (status) {
      elements.push({
        tag: 'note',
        elements: [{ tag: 'plain_text', content: status }],
      });
    }

    const card = {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template,
        title: { tag: 'plain_text', content: title },
      },
      elements,
    };
    return JSON.stringify(card);
  }

  /**
   * Send one message card to a chat.
   *
   * 与旧的 sendText 的区别：发的是 interactive 卡片，返回的 message_id
   * 后续可以用 patchCard 原地更新，实现「本轮回复持续增长」。
   * @param {{ chatId?: string, userId?: string, text: string, idempotencyKey?: string, title?: string, status?: string, template?: string }} message - destination and body.
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async sendCard(message) {
    const args = ['im', '+messages-send', '--as', this.as];
    if (message.chatId) args.push('--chat-id', message.chatId);
    else if (message.userId) args.push('--user-id', message.userId);
    else throw new LarkCliError('sendCard needs chatId or userId');
    if (message.idempotencyKey) args.push('--idempotency-key', message.idempotencyKey);
    args.push('--msg-type', 'interactive');
    args.push('--content', LarkCli.cardContent(message.text, {
      title: message.title, status: message.status, template: message.template,
    }));
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * Send one plain-text message to a chat.
   *
   * 保留给不需要后续更新的场景（系统提示、错误说明等）：卡片更重，
   * 一次性消息没必要为此付出解析成本。
   * @param {{ chatId?: string, userId?: string, text: string, idempotencyKey?: string }} message - destination and body.
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async sendText(message) {
    const args = ['im', '+messages-send', '--as', this.as];
    if (message.chatId) args.push('--chat-id', message.chatId);
    else if (message.userId) args.push('--user-id', message.userId);
    else throw new LarkCliError('sendText needs chatId or userId');
    if (message.idempotencyKey) args.push('--idempotency-key', message.idempotencyKey);
    args.push('--text', message.text);
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * 建群：bot 当群主，显式拉人。
   * @param {{ name: string, users?: string[], description?: string, type?: string }} input - 群名与成员。
   * @returns {Promise<Record<string, unknown>>} CLI 返回的 JSON。
   */
  async createChat(input) {
    const name = String(input?.name ?? '').trim();
    if (!name) throw new LarkCliError('createChat needs name');
    const args = ['im', '+chat-create', '--as', this.as, '--name', name];
    const users = Array.isArray(input?.users) ? input.users.filter((u) => typeof u === 'string' && u) : [];
    if (users.length) args.push('--users', users.join(','));
    if (input?.description) args.push('--description', String(input.description).slice(0, 100));
    if (input?.type) args.push('--type', String(input.type));
    if (this.as === 'bot') args.push('--set-bot-manager');
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * 列一个群的真实成员（用户与机器人分开）。
   * @param {{ chatId: string, pageAll?: boolean }} input - 目标群。
   * @returns {Promise<Record<string, unknown>>} CLI 返回的 JSON。
   */
  async chatMembers(input) {
    const chatId = String(input?.chatId ?? '');
    if (!chatId) throw new LarkCliError('chatMembers needs chatId');
    const args = ['im', '+chat-members-list', '--as', this.as, '--chat-id', chatId];
    if (input?.pageAll !== false) args.push('--page-all');
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * 往群里补拉成员（幂等：已在内的人不报错）。
   * @param {{ chatId: string, users: string[] }} input - 目标群与 open_id 列表。
   * @returns {Promise<Record<string, unknown>>} CLI 返回的 JSON。
   */
  async addChatMembers(input) {
    const chatId = String(input?.chatId ?? '');
    const users = Array.isArray(input?.users) ? input.users.filter((u) => typeof u === 'string' && u) : [];
    if (!chatId || !users.length) return {};
    const args = ['im', 'chat.members', 'create', '--as', this.as, '--chat-id', chatId,
      '--member-id-type', 'open_id', '--succeed-type', '1',
      '--data', JSON.stringify({ id_list: users })];
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }
  /**
   * 更新一张已经发出的卡片（本轮回复的增量呈现）。
   *
   * messages.patch 只接受 interactive 类型，且消息必须在 14 天内，
   * content ≤ 30 KB —— 三者都由 {@link cardContent} 和调用方保证。
   * @param {{ messageId: string, text: string, title?: string, status?: string, template?: string }} message - target card and new body.
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async patchCard(message) {
    const args = [
      'im', 'messages', 'patch',
      '--as', this.as,
      '--message-id', message.messageId,
      '--data', JSON.stringify({
        content: LarkCli.cardContent(message.text, {
          title: message.title, status: message.status, template: message.template,
        }),
      }),
    ];
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * Edit one already-sent text message in place.
   *
   * 2026-10-28 新增：用于「本轮回复在同一条消息里增量更新」。
   * 机器人只能编辑自己发的文本/post 消息；交互卡片要走 `messages patch`。
   * @param {{ messageId: string, text: string }} message - target message and new body.
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async editText(message) {
    const args = ['im', '+messages-edit', '--as', this.as, '--message-id', message.messageId, '--text', message.text];
    const { envelope } = await this.run(args);
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * Send one image or file to a chat.
   *
   * `lark-cli` accepts a cwd-relative local path and rejects absolute paths, so
   * the caller passes a relaunch directory (`cwd`) together with the relative
   * name of a staged copy.
   * @param {{
   *   chatId?: string,
   *   userId?: string,
   *   kind: 'image' | 'file' | 'video' | 'audio',
   *   relativePath: string,
   *   cwd: string,
   *   videoCoverRelativePath?: string,
   *   text?: string,
   *   idempotencyKey?: string,
   * }} media - destination and staged media.
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async sendMedia(media) {
    const args = ['im', '+messages-send', '--as', this.as];
    if (media.chatId) args.push('--chat-id', media.chatId);
    else if (media.userId) args.push('--user-id', media.userId);
    else throw new LarkCliError('sendMedia needs chatId or userId');
    if (media.idempotencyKey) args.push('--idempotency-key', media.idempotencyKey);
    // 2026-10-28 修正（实测得出）：
    //   · --attachment 只接受上传后的 file_xxx key，本地路径一律报
    //     "key must be a file/folder key"，所以原来「图片+文字走 post」这条路根本不通；
    //   · --image / --video / --file 都不能和 --text / --markdown 同时出现，
    //     飞书不允许一条消息里图片和文字并存。
    // 所以这里只发媒体本身，文字由调用方另发一条（调用方负责顺序）。
    if (media.kind === 'image') {
      args.push('--image', media.relativePath);
    } else {
      if (media.kind === 'video') {
        args.push('--video', media.relativePath);
        const cover = media.videoCoverRelativePath;
        if (!cover) {
          throw new LarkCliError('video needs a cover image');
        }
        args.push('--video-cover', cover);
      } else if (media.kind === 'audio') {
        args.push('--audio', media.relativePath);
      } else {
        args.push('--file', media.relativePath);
      }
    }
    const { envelope } = await this.run(args, { cwd: media.cwd, timeoutMs: 180_000 });
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * 下载一条消息里的图片/文件资源（2026-12-16 新增，供「接收图片」用）。
   *
   * lark-cli 要求 --output 落在允许的根目录（cwd / 临时目录 / 文件店）内；
   * 调用方把 cwd 设为收件目录、output 只给文件名即可。
   * @param {{ messageId: string, fileKey: string, type: 'image' | 'file', output: string, cwd: string }} resource
   * @returns {Promise<Record<string, unknown>>} the CLI's JSON result.
   */
  async downloadMessageResource(resource) {
    const args = [
      'im',
      '+messages-resources-download',
      '--as',
      this.as,
      '--message-id',
      resource.messageId,
      '--file-key',
      resource.fileKey,
      '--type',
      resource.type,
      '--output',
      resource.output,
    ];
    const { envelope } = await this.run(args, { cwd: resource.cwd, timeoutMs: 180_000 });
    return /** @type {Record<string, unknown>} */ (envelope ?? {});
  }

  /**
   * Start a long-lived event consumer and yield one parsed event per NDJSON line.
   *
   * Restart policy belongs to the caller: the generator returns (rather than
   * throwing) when the child exits, so a supervisor can simply re-enter it.
   * @param {{
   *   eventKey?: string,
   *   as?: string,
   *   timeoutMs?: number,
   *   signal: AbortSignal,
   *   onReady?: () => void,
   *   onDiagnostic?: (line: string) => void,
   * }} options - subscription parameters.
   * @returns {AsyncGenerator<Record<string, unknown>, void, void>} parsed events.
   */
  async *consume(options) {
    const eventKey = options.eventKey ?? MESSAGE_EVENT;
    const timeoutMs = options.timeoutMs ?? 900_000;
    const args = [
      ...this.baseArgs(),
      'event',
      'consume',
      eventKey,
      '--as',
      options.as ?? this.as,
      '--timeout',
      `${Math.max(5_000, Math.round(timeoutMs / 1000))}s`,
    ];
    const child = spawn(this.cliPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.children.add(child);
    const queue = [];
    let waiter = null;
    let closed = false;
    let ready = false;
    let buffer = '';
    let stderrTail = '';

    const wake = () => {
      const resume = waiter;
      waiter = null;
      resume?.();
    };
    const push = (item) => {
      queue.push(item);
      wake();
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) {
          const parsed = parseJsonOutput(line);
          if (parsed !== undefined) push({ kind: 'event', value: parsed });
        }
        index = buffer.indexOf('\n');
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4_000);
      for (const rawLine of String(chunk).split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (!ready && line.includes('[event] ready')) {
          ready = true;
          options.onReady?.();
        } else {
          options.onDiagnostic?.(line);
        }
      }
    });
    child.on('error', (error) => {
      closed = true;
      push({ kind: 'error', value: String(error) });
    });
    child.on('close', (code) => {
      closed = true;
      push({ kind: 'closed', value: { code, stderr: stderrTail } });
    });

    const abort = () => {
      closed = true;
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      wake();
    };
    if (options.signal.aborted) abort();
    else options.signal.addEventListener('abort', abort, { once: true });

    try {
      while (true) {
        if (queue.length === 0) {
          if (closed) return;
          // eslint-disable-next-line no-await-in-loop -- single-consumer queue.
          await new Promise((resolve) => {
            waiter = resolve;
          });
          continue;
        }
        const item = queue.shift();
        if (item.kind === 'event') yield /** @type {Record<string, unknown>} */ (item.value);
        else if (item.kind === 'error') throw new LarkCliError(item.value);
        else return;
      }
    } finally {
      options.signal.removeEventListener('abort', abort);
      abort();
      this.children.delete(child);
    }
  }

  /** Terminate every child this wrapper started. */
  dispose() {
    for (const child of this.children) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    this.children.clear();
  }
}

/**
 * 读 lark-cli 配置里登记的授权用户 open_id（建群时默认拉进去）。
 * 配置在 `~/.lark-cli/config.json` 的 `apps[].users[].userOpenId`。
 * @param {string} [profile] - 指定的 profile，缺省取第一个 app。
 * @returns {string[]} 去重后的 open_id 列表。
 */
export function profileOwners(profile) {
  try {
    const file = path.join(homedir(), '.lark-cli', 'config.json');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const apps = Array.isArray(doc?.apps) ? doc.apps : [];
    const target = profile ? apps.find((a) => a?.profile === profile || a?.name === profile) : apps[0];
    const users = Array.isArray(target?.users) ? target.users : [];
    return [...new Set(users.map((u) => String(u?.userOpenId ?? '')).filter((v) => v.startsWith('ou_')))];
  } catch {
    return [];
  }
}