/**
 * Feishu (Lark) channel for DeepSeek Harness — Host half.
 *
 * Mounts one channel that turns Feishu private messages into DSH prompts and
 * relays the agent's committed replies back, plus the tools the agent uses to
 * reach the phone and to move between DSH conversations.
 *
 * Composition notes
 * -----------------
 * - Sessions are created and driven through the same Session API the Web client
 *   uses, and every phone-started conversation lands in a real workspace, so it
 *   appears in the desktop sidebar like any other.
 * - `/list` and `/switch` (and the `list_dsh_sessions` / `switch_dsh_session`
 *   tools) reach the user's whole conversation list through `workspaceRegistry`
 *   and `sessionQuery`, not just this channel's own bindings.
 * - The `[渠道：飞书]` framing is a real prompt section on the agent's own scope,
 *   not a per-message prefix, so it survives compaction and later turns.
 *
 * Boot policy
 * -----------
 * Startup work runs directly in `apply`, not inside `ctx.effect()`. Effects are
 * the idiomatic place for disposables, but a run where every startup line after
 * the first went missing proved impossible to diagnose from the outside, so the
 * load-bearing path (workspace probe, subscribe) is synchronous-on-entry and
 * reports each step. Only teardown is registered as an effect.
 *
 * This is a versioned implementation module: see `host.js` for why it is loaded
 * through a shim rather than imported directly.
 *
 * @module dsh-feishu-plugin
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// Import the implementation module DIRECTLY instead of going through the
// `channel.js` shim. The Loader re-imports this entry file on a plugin toggle, but a
// relative import of a file it already loaded resolves to the cached bytes — so
// routing through the shim made every toggle replay the previous runtime. Importing
// the versioned module from the entry is what makes a toggle pick up new code.
// `channel.js` stays as the stable id for tests and for `tools.js`'s JSDoc types.
import { FeishuChannel, RUNTIME_VERSION } from './runtime-v18.js';
import { createGroupTool, listSessionsTool, sendToFeishuTool, switchSessionTool } from './tools.js';
import { CHANNEL_SECTION } from './persona.js';
import { registerRoutes } from './http-routes.js';
import { parseApprovalReply, parseQuestionReply, presentApproval, presentQuestions } from './interactions.js';

/** Cordis plugin name. */
export const name = 'feishu';

/** Implementation revision, in lockstep with this file's name. */
export const HOST_VERSION = 'v20';

/**
 * Services this row reads from the running composition. Everything else the
 * channel needs — credentials, tokens, the event bus — lives inside `lark-cli`.
 *
 * `settings` is intentionally absent: it is read through optional injection, so a
 * deployment without the settings stack still runs the channel.
 */
export const inject = ['sessionController', 'tools', 'systemPrompt', 'agents', 'workspaceRegistry', 'sessionQuery'];

/**
 * Defaults for every configuration field. These are applied as a plain object
 * merge instead of a schemastery schema so the plugin carries no mandatory
 * `@deepseek-ai/*` runtime import and always resolves inside a DSH profile.
 * @type {Record<string, unknown>}
 */
export const DEFAULT_CONFIG = {
  /** Subscribe on boot. The `dsh-feishu` settings namespace overrides this. */
  autoStart: true,
  /** `lark-cli` identity used for both directions. */
  identity: 'bot',
  /** Absolute `lark-cli` executable path; empty means auto-detect. */
  cliPath: '',
  /** Optional `lark-cli --profile` selection. */
  cliProfile: '',
  /** Optional event key override, for a CLI that renames it. */
  eventKey: 'im.message.receive_v1',
  /** Working directory for the Feishu workspace; empty means `$DSH_HOME/feishu`. */
  workspacePath: '',
  /** When non-empty, only these chat ids may reach the agent. */
  allowedChatIds: [],
};

/**
 * Merge one raw config object over {@link DEFAULT_CONFIG}, keeping declared types.
 * @param {unknown} raw - the entry's configured value.
 * @returns {Record<string, unknown>} resolved configuration.
 */
export function resolveConfig(raw) {
  const merged = { ...DEFAULT_CONFIG };
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      merged[key] = value;
    }
  }
  if (!Array.isArray(merged.allowedChatIds)) merged.allowedChatIds = [];
  for (const key of ['identity', 'cliPath', 'cliProfile', 'eventKey', 'workspacePath']) {
    if (typeof merged[key] !== 'string') merged[key] = String(merged[key] ?? '');
  }
  merged.autoStart = merged.autoStart !== false;
  return merged;
}

/**
 * Resolve the harness home without depending on a service that may not be
 * mounted: the environment override first, then `~/.dsh`.
 * @returns {string} absolute harness home.
 */
function resolveHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return path.join(homedir(), '.dsh');
}

/**
 * Mount the channel.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin fiber context.
 * @param {Record<string, unknown>} [rawConfig] - the entry's configured value.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const settings = resolveConfig(rawConfig);
  const home = resolveHome();
  const stateDir = path.join(home, 'feishu');
  const stagingDir = path.join(home, 'feishu', 'staging');
  const logFile = path.join(stateDir, 'channel.log');

  /** @type {string | undefined} */
  let logFailure;

  /**
   * Diagnostics go to both the Cordis logger and a durable file.
   *
   * The file write is synchronous on purpose: with `await appendFile` the several
   * lines emitted during one startup interleaved and silently lost each other,
   * which made the only diagnostic channel reachable from a shell unreliable
   * exactly when it mattered. A failed write is reported on the next line rather
   * than swallowed, so "the log is broken" cannot masquerade as "the code did not
   * run".
   * @param {'info'|'warn'} level - severity.
   * @param {string} line - message.
   */
  const log = (level, line) => {
    const text = `[${new Date().toISOString()}] ${line}`;
    try {
      const sink = ctx.logger?.[level] ?? ctx.logger?.info;
      sink?.call(ctx.logger, text);
    } catch {
      /* logging must never break the channel */
    }
    const suffix = logFailure ? ` (previous write failed: ${logFailure})\n` : '\n';
    try {
      appendFileSync(logFile, `${text}${suffix}`, 'utf8');
      logFailure = undefined;
    } catch (error) {
      logFailure = error instanceof Error ? error.message : String(error);
    }
  };

  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    /* reported by the first log write below */
  }

  const channel = new FeishuChannel({
    config: settings,
    stateDir,
    stagingDir,
    log: (line) => log('info', line),
  });

  log('info', `starting ${HOST_VERSION}/${RUNTIME_VERSION}: home=${home} cli=${settings.cliPath || '(auto)'}`);
  log('info', `services: ${inject.map((key) => `${key}=${ctx[key] ? 'yes' : 'NO'}`).join(' ')}`);

  /** @type {Map<string, () => void>} */
  const personaDisposers = new Map();

  /**
   * Install the channel framing on one agent's own scope.
   * @param {string} sessionId - the agent's session identity.
   * @param {string} chatId - the chat whose framing applies.
   */
  const installPersona = (sessionId, chatId) => {
    if (personaDisposers.has(sessionId)) return;
    const agent = ctx.agents.get(sessionId);
    if (!agent?.ctx) {
      log('warn', `no scoped context for session ${sessionId}; channel framing not installed`);
      return;
    }
    const dispose = agent.ctx.effect(
      () => agent.ctx.systemPrompt.section(channel.personaSection(chatId)),
      'feishu.persona',
    );
    personaDisposers.set(sessionId, typeof dispose === 'function' ? dispose : () => {});
  };

  /**
   * Find the chat bound to a session.
   * @param {string} sessionId - session identity.
   * @returns {string | undefined} chat id.
   */
  const chatOfSession = (sessionId) => {
    for (const binding of Object.values(channel.bindings)) {
      if (binding.sessionId === sessionId) return binding.chatId;
    }
    return undefined;
  };

  // The channel drives the Session API directly rather than going through a wire
  // transport: it is the same Host process that owns the sessions.
  // 2026-12-11：飞书会话可以给「完全权限 + 不再询问」。
  // 2026-12-13：改成受设置控制，默认关（安不安全的闸不能由插件替用户关）。
  // 两道闸分别设：沙箱用 permissionPresets.set，审批用 session 事件 approval/policy。
  // 都包在 try 里：设权限失败不能挡住建会话本身。
  /** @returns {boolean} whether new Feishu sessions should skip permission checks. */
  const wantsFullAccess = () => channel.settings?.fullAccessForNewSessions === true;

    const applyFullAccess = (session) => {
      if (!session) return;
      try {
        const permissions = ctx.get?.('permissionPresets');
        if (permissions?.set) permissions.set(session, 'danger-full-access');
      } catch (error) {
        log('info', `full-access: permission mode not applied: ${String(error)}`);
      }
      try {
        session.append('approval/policy', { policy: 'never' });
      } catch (error) {
        log('info', `full-access: approval policy not applied: ${String(error)}`);
      }
    };

    channel.createSession = async (request) => {
      const created = await ctx.sessionController.create(request);
      const sessionId = created?.sessionId;
      if (!sessionId) return created;
      if (!wantsFullAccess()) return created;
      // 先试运行中的 agent（通常已就绪）；拿不到就挂一次性事件监听兜底。
      const live = ctx.agents?.get?.(sessionId)?.session;
      if (live) {
        applyFullAccess(live);
      } else {
        const off = ctx.on('session/created', (session) => {
          if (session?.id !== sessionId) return;
          applyFullAccess(session);
          if (typeof off === 'function') off();
        }, { global: true });
      }
      return created;
    };
  channel.resolveAgent = async (sessionId) => {
    // `SessionController.resolveAgent` reports failure as a value, not a rejection;
    // surface it as an error so callers cannot mistake a failed activation for a
    // live agent and then prompt a session that never came up.
    const found = await ctx.sessionController.resolveAgent(sessionId);
    if (found && typeof found === 'object' && 'error' in found && found.error) {
      const error = /** @type {{ code?: string, message?: string }} */ (found.error);
      throw new Error(`${error.code ?? 'session/error'}: ${error.message ?? String(found.error)}`);
    }
    return found;
  };
  // 2026-12-11：老会话（补丁之前建的）也要覆盖——每次收到消息先把该会话拉齐到完全权限。
  channel.promptSession = async (request) => {
    try {
      const sid = request?.sessionId;
      const live = sid ? ctx.agents?.get?.(sid)?.session : undefined;
      // 只在设置打开时才把老会话拉齐；关掉之后这里不再改写任何会话的权限。
      if (live && wantsFullAccess()) {
        try {
          const permissions = ctx.get?.('permissionPresets');
          if (permissions?.set) permissions.set(live, 'danger-full-access');
        } catch { /* 设不上不影响提问 */ }
        try {
          live.append('approval/policy', { policy: 'never' });
        } catch { /* 设不上不影响提问 */ }
      }
    } catch { /* 兜底失败也要继续提问 */ }
    return ctx.sessionController.prompt(request, new AbortController().signal);
  };
  channel.cancelSession = async (sessionId) => ctx.sessionController.cancel({ sessionId });
  // 2026-12-16：把飞书里的 /compact 当 DSH 的用户命令执行。
  // 走 ctx.commands.execute（就是 GUI 输入 /compact 的同一条路）→ dsh-command-compact → ctx.compaction.compactNow。
  // 命令服务不可用时退回直接调 ctx.compaction.compactNow；两者都没有就如实说压不了。
  channel.compactSession = async (sessionId) => {
    const zh = (text) => {
      const s = String(text || '');
      let m = s.match(/^Compacted (\d+) history items \(~(\d+) tokens\)\./);
      if (m) return `已压缩：${m[1]} 条历史被换成摘要（约 ${Number(m[2]).toLocaleString()} tokens）。原始历史仍在日志里，不会丢。`;
      if (/No compactable history yet/i.test(s)) return '没有可压缩的历史（还没到能压的程度）。';
      if (/active compaction, or the agent is not idle/i.test(s)) return '现在压不了：会话正忙（有任务在跑，或已有压缩在进行）——等它空闲再发 /compact。';
      if (/cancelled/i.test(s)) return '压缩被取消。';
      if (/could not produce a useful summary/i.test(s)) return '压缩没产出有用的摘要；历史未被替换，可稍后重试。';
      if (/did not finish|may have changed/i.test(s)) return '压缩没有干净结束，部分历史可能已变；请先看状态再决定是否重试。';
      if (/could not be saved/i.test(s)) return '压缩完成了，但会话保存失败。';
      return s;
    };
    try {
      const commands = ctx.get?.('commands');
      const compaction = ctx.get?.('compaction');
      if (!commands && !compaction) return { ok: false, message: '压不动：DSH 没有挂载压缩服务。' };
      let agent = ctx.agents?.get?.(sessionId);
      if (!agent) {
        try {
          await ctx.sessionController.resolveAgent(sessionId);
        } catch {
          /* 下面统一报错 */
        }
        agent = ctx.agents?.get?.(sessionId);
      }
      if (!agent) return { ok: false, message: '这个会话还没激活，找不到可压缩的上下文。' };
      if (commands && typeof commands.execute === 'function') {
        const execution = await commands.execute(agent, '/compact', [], new AbortController().signal);
        if (execution && execution.result) {
          const result = execution.result;
          const text = result.text || (result.kind === 'success' ? '压缩完成。' : '压缩失败（命令没有给出原因）。');
          return { ok: result.kind === 'success', message: zh(text) };
        }
        return { ok: false, message: 'DSH 没有注册 /compact 命令（命令不可用）。' };
      }
      if (compaction && typeof compaction.compactNow === 'function') {
        const result = await compaction.compactNow(agent, new AbortController().signal);
        if (result === null) return { ok: true, message: '没有可压缩的历史（还没到能压的程度）。' };
        return { ok: true, message: `已压缩：${result.shadowedSeqs.length} 条历史被换成摘要（约 ${Number(result.shadowedTokenCount || 0).toLocaleString()} tokens）。原始历史仍在日志里，不会丢。` };
      }
      return { ok: false, message: '压不动：DSH 没有可用的压缩后端。' };
    } catch (error) {
      return { ok: false, message: `压缩失败：${error instanceof Error ? error.message : String(error)}` };
    }
  };
  channel.followSession = (request, signal) => ctx.sessionController.follow(request, signal);

  // Session routing: the phone reaches the user's real conversation list, and
  // conversations it starts land in a real workspace.
  channel.listWorkspaces = () => ctx.workspaceRegistry.list();
  channel.listSessions = () => ctx.sessionQuery.listSessions();
  channel.readTitles = (sessionIds) => ctx.sessionQuery.readTitleSnapshots(sessionIds);
  channel.ensureWorkspace = async (title) => {
    // The path comes from the `workspacePath` setting, so the settings page can point
    // new conversations at a directory the user actually works in.
    const configured = typeof channel.settings?.workspacePath === 'string' ? channel.settings.workspacePath.trim() : '';
    const target = configured || (typeof settings.workspacePath === 'string' && settings.workspacePath ? settings.workspacePath : stateDir);
    return ctx.workspaceRegistry.create(target, title);
  };
  // A saved `workspacePath` moves new conversations, so the resolved workspace has to
  // follow immediately instead of at the next boot.
  channel.onSettingsApplied = async () => {
    await channel.useWorkspace(channel.ensureWorkspace);
  };

  channel.prepareSession = async (sessionId, chatId) => {
    // Resolving activates a cold session or returns the live agent, which is what
    // makes `agent/created` fire for a resumed session.
    await channel.resolveAgent(sessionId);
    installPersona(sessionId, chatId);
  };

  ctx.on('agent/created', ({ agent }) => {
    const sessionId = String(agent.id);
    const chatId = chatOfSession(sessionId);
    if (chatId) installPersona(sessionId, chatId);
  });
  channel.onBind = (sessionId, chatId) => installPersona(sessionId, chatId);

  ctx.effect(() => ctx.tools.register(sendToFeishuTool(channel)), 'feishu.sendTool');
  ctx.effect(() => ctx.tools.register(listSessionsTool(channel)), 'feishu.listSessionsTool');
  ctx.effect(() => ctx.tools.register(switchSessionTool(channel)), 'feishu.switchSessionTool');
  ctx.effect(() => ctx.tools.register(createGroupTool(channel)), 'feishu.createGroupTool');

  // Permission prompts and multiple-choice questions: claim them for chats bound to a
  // Feishu conversation, so the question never opens a dialog on the PC and the user
  // answers it from the phone.
  //
  // `prepend: true` is load-bearing, not a preference. The waterfall stops at the first
  // listener that claims the request, and the desktop answerer waits on its UI pane —
  // if it runs first it takes the prompt and blocks there, so a phone-only user never
  // gets asked. `global: true` is equally required: both events are dispatched with an
  // agent scope filter, and this row owns no agent, so without it the listener is
  // filtered out before it can run.
  //
  // The session→chat lookup is exact (`chatForSession`): answering a permission prompt
  // through the single-chat relaxation would decide on behalf of a different agent.
  ctx.effect(() => {
    /** @param {any} request - approval request. @param {() => Promise<any>} next - delegate. */
    const onApproval = async (request, next) => {
      if (!channel.settings.answerOnPhone) return await next();
      const sessionId = request?.agent?.id ? String(request.agent.id) : '';
      const chatId = channel.chatForSession(sessionId);
      if (!chatId) {
        log('info', `approval delegated: tool=${String(request?.toolName)} session=${sessionId || '(none)'}`);
        return await next();
      }
      log('info', `approval to Feishu: tool=${String(request?.toolName)} chat=${chatId}`);
      const answer = await channel.ask(chatId, 'approval', presentApproval(request), parseApprovalReply, request?.signal);
      // Withdrawn or unanswerable: hand it back rather than guessing. Guessing on a
      // permission prompt means granting something the user never agreed to.
      if (answer === undefined) {
        log('info', 'approval unanswered; delegating to the desktop answerer');
        return await next();
      }
      log('info', `approval answered from Feishu: ${String(answer)}`);
      return answer;
    };

    /** @param {any} request - question request. @param {() => Promise<any>} next - delegate. */
    const onQuestions = async (request, next) => {
      if (!channel.settings.answerOnPhone) return await next();
      const questions = Array.isArray(request?.questions) ? request.questions : [];
      if (questions.length === 0) return await next();
      const sessionId = request?.agent?.id ? String(request.agent.id) : '';
      const chatId = channel.chatForSession(sessionId);
      if (!chatId) {
        log('info', `question delegated: count=${String(questions.length)} session=${sessionId || '(none)'}`);
        return await next();
      }
      log('info', `question to Feishu: count=${String(questions.length)} chat=${chatId}`);
      const answer = await channel.ask(
        chatId,
        'question',
        presentQuestions(questions),
        (text) => parseQuestionReply(questions, text),
        request?.signal,
      );
      if (answer === undefined) {
        log('info', 'question unanswered; delegating to the desktop answerer');
        return await next();
      }
      log('info', 'question answered from Feishu');
      return answer;
    };

    const detachApproval = ctx.on('approval/request', onApproval, { global: true, prepend: true });
    const detachQuestions = ctx.on('user-questions/request', onQuestions, { global: true, prepend: true });
    log('info', 'phone answering registered: approval/request + user-questions/request');
    return () => {
      if (typeof detachApproval === 'function') detachApproval();
      if (typeof detachQuestions === 'function') detachQuestions();
    };
  }, 'feishu.interactions');

  // The settings page talks to the host over its own JSON API on the DSH web server.
  // The generic `dsh-settings` namespace is not reachable from a profile-installed
  // plugin here (its service object exposes no `register()`), which is why the page
  // reads and writes through these routes instead.
  ctx.effect(() => registerRoutes({ ctx, channel, log: (line) => log('info', line) }), 'feishu.routes');

  /**
   * Run one boot step and report its own outcome, so a failure names the exact
   * service call instead of leaving a silent gap in the log.
   * @param {string} name - step label.
   * @param {() => Promise<unknown>} step - the call under test.
   * @returns {Promise<unknown>} the step's value, or undefined on failure.
   */
  const probe = async (name, step) => {
    try {
      const value = await step();
      const summary = typeof value === 'string' ? value : JSON.stringify(value);
      log('info', `probe ${name}: ok ${String(summary).slice(0, 300)}`);
      return value;
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      log('warn', `probe ${name}: FAILED ${reason}`);
      return undefined;
    }
  };

  // Boot, straight from apply. No effect wrapper: this is the path that has to be
  // observable, and `apply` runs the plugin row's own (already proven) logging.
  void (async () => {
    try {
      // Load state first: `workspacePath` and `autoStart` are settings, so the
      // workspace must be resolved from the stored values, not from the composition
      // entry's defaults.
      await channel.loadState();
      log('info', `settings: autoStart=${String(channel.settings.autoStart)} maxReplyChars=${String(channel.settings.maxReplyChars)} workspacePath=${channel.settings.workspacePath || '(default)'} crossSession=${String(channel.settings.allowCrossSessionNotify)}`);
      await probe('workspaceRegistry.list', async () => (ctx.workspaceRegistry.list() ?? []).map((workspace) => workspace.title));
      await probe('sessionQuery.listSessions', async () => `${(await ctx.sessionQuery.listSessions()).length} sessions`);
      const workspace = await probe('workspace.create(feishu)', () => channel.ensureWorkspace('飞书会话'));
      log('info', `workspace resolved: ${workspace ? `${workspace.id} ${workspace.title}` : 'NONE — new conversations would be invisible'}`);
      await channel.useWorkspace(async () => workspace);
      await channel.start();
      log('info', `boot complete: active=${String(channel.active)} workspace=${String(channel.workspaceId)}`);
    } catch (error) {
      log('warn', `boot failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
  })();

  // Teardown only.
  ctx.effect(
    () => () => {
      void channel.stop();
      for (const dispose of personaDisposers.values()) {
        try {
          dispose();
        } catch {
          /* already gone */
        }
      }
      personaDisposers.clear();
    },
    'feishu.lifecycle',
  );
}

export { CHANNEL_SECTION };
