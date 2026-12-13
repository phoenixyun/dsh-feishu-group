import { profileOwners } from './lark-cli.js';
/**
 * The single model-facing tool the channel adds: `send_to_feishu`.
 *
 * The agent's only way to reach the user is this call, so it accepts both a text
 * body and local file paths. Images and video render inline in Feishu; everything
 * else arrives as an attachment.
 *
 * The definition is a plain object rather than `defineTool(...)` from
 * `@deepseek-ai/dsh-tools`, so this plugin carries no `@deepseek-ai/*` runtime
 * dependency and therefore cannot fail to resolve inside a DSH profile. The
 * registry's contract is only a name, a description, a parameter JSON Schema, a
 * canonical output schema, and an `execute`; arguments are validated here.
 */

/** Parameter schema, using the enforced JSON Schema subset the registry accepts. */
const PARAMETERS = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      description: 'Message body, plain text, kept short for a phone screen.',
    },
    files: {
      type: 'array',
      description: 'Local file paths to deliver (absolute, or relative to the session workspace).',
      items: { type: 'string' },
    },
    chat_id: {
      type: 'string',
      description: 'Optional Feishu chat id override. Omit to use the conversation that invoked you.',
    },
  },
  additionalProperties: false,
};

/** Canonical output schema for a successful send. */
const OUTPUT = {
  type: 'object',
  properties: {
    delivered: { type: 'boolean', description: 'Whether anything reached the user.' },
    detail: { type: 'string', description: 'Short human-readable summary.' },
  },
  required: ['delivered', 'detail'],
  additionalProperties: false,
};

const DESCRIPTION = [
  'Reach the user on Feishu (their phone): send files, and post progress text.',
  'Pass `files` with local file paths to deliver images, video, documents or archives —',
  'images and video show inline, other types arrive as attachments.',
  '`text` without files is appended into the card that already represents this turn,',
  'so it is safe to use for interim progress: it will NOT create a duplicate message.',
  'Your normal reply is also delivered automatically, so for the final answer just write',
  'it as your reply — do not repeat the same text through this tool.',
  'Prefer sending a finished artifact over telling the user to open a path on this machine.',
].join(' ');

/**
 * Render the tool result for the model.
 * @param {{ delivered: boolean, detail: string }} value - canonical value.
 * @returns {Array<{ type: 'text', text: string }>} content blocks.
 */
function renderResult(value) {
  return [{ type: 'text', text: value.delivered ? `已发送：${value.detail}` : `未发送：${value.detail}` }];
}

/**
 * Build the tool definition bound to one channel.
 * @param {import('./channel.js').FeishuChannel} channel - the live channel.
 * @param {{ cwd?: string }} [options] - default base directory for relative paths.
 * @returns {Record<string, unknown>} registry-ready tool definition.
 */
export function sendToFeishuTool(channel, options = {}) {
  return {
    name: 'send_to_feishu',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT,
      render: (_args, value) => renderResult(value),
    },
    /**
     * @param {unknown} rawArgs - model-supplied arguments.
     * @param {{ agent?: { id?: string } }} exec - execution context.
     * @returns {Promise<{ delivered: boolean, detail: string }>} canonical value.
     */
    async execute(rawArgs, exec) {
      const args = rawArgs && typeof rawArgs === 'object' ? /** @type {Record<string, unknown>} */ (rawArgs) : {};
      const chatId = typeof args.chat_id === 'string' && args.chat_id ? args.chat_id : channel.resolveTarget(exec);
      if (!chatId) {
        return { delivered: false, detail: 'no Feishu conversation is bound yet; ask the user to message the bot first' };
      }
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      const files = Array.isArray(args.files) ? args.files.filter((item) => typeof item === 'string' && item) : [];
      if (!text && files.length === 0) {
        return { delivered: false, detail: 'nothing to send: provide text and/or files' };
      }
      // 2026-10-28：纯文本不再另发一条，而是并进「本轮那张卡片」。
      //
      // 背景：渠道每轮会把 agent 的正文自动发成卡片（followLoop）。如果 agent 又调
      // 这个工具发一遍文字，用户就会收到两张内容一样的卡片 —— 抓到过两次。硬拒绝
      // 又会让 agent 在长任务中途没法主动汇报。
      //
      // 所以改成「写进当前卡片」：channel.deliverToTurnCard 读 current-turn.json
      // 里的 messageId，有就 patch 同一张，没有才新建。这样 agent 主动说话和
      // 自动转发落到同一处，既不重复，也不丢进度。
      if (files.length === 0) {
        const result = await channel.deliverToTurnCard(chatId, text);
        return {
          delivered: result.delivered,
          detail: result.detail,
        };
      }
      const result = await channel.deliverFiles(chatId, { text, files, cwd: options.cwd });
      return {
        delivered: result.delivered.length > 0 || text.length > 0,
        detail: `sent ${result.delivered.length} file(s) [${result.delivered.join(', ')}] and ${text.length} chars of text to ${chatId}`,
      };
    },
    /**
     * Sends are serialized per chat by the channel's FIFO, so overlapping calls
     * cannot interleave one call's file with another call's text.
     * @returns {boolean} always safe.
     */
    isConcurrencySafe() {
      return true;
    },
  };
}

const LIST_DESCRIPTION = [
  'List the DSH sessions (conversations) this machine has, newest first, grouped by workspace.',
  'Use this when the user asks what conversations exist, or wants to move to another one.',
  'Each row carries the index, title, workspace and session id accepted by switch_dsh_session.',
].join(' ');

const SWITCH_DESCRIPTION = [
  'Move the current Feishu conversation onto an existing DSH session, so the user',
  'keeps talking to that conversation from their phone. Resolve the target first with',
  'list_dsh_sessions, then pass its index, its exact title, or its session id.',
  'This changes which conversation the Feishu chat is bound to; the previous session',
  'is left untouched.',
].join(' ');

/**
 * `list_dsh_sessions`: expose the real conversation list to the model, so
 * "switch to the other one" works without the user remembering an index.
 * @param {import('./channel.js').FeishuChannel} channel - the live channel.
 * @returns {Record<string, unknown>} registry-ready tool definition.
 */
export function listSessionsTool(channel) {
  return {
    name: 'list_dsh_sessions',
    description: LIST_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      // The registry requires the wrapper object `{ schema, render }`; handing it a
      // bare JSON Schema throws `must declare output { schema, render, ... }` and
      // takes the whole plugin row down with it.
      schema: {
        type: 'object',
        properties: {
          sessions: {
            type: 'array',
            description: 'Newest-first sessions.',
            items: {
              type: 'object',
              properties: {
                index: { type: 'integer' },
                sessionId: { type: 'string' },
                title: { type: 'string' },
                workspace: { type: 'string' },
                live: { type: 'boolean' },
              },
              required: ['index', 'sessionId', 'title', 'workspace', 'live'],
              additionalProperties: false,
            },
          },
          current: { type: 'string', description: 'Session the calling Feishu chat is bound to.' },
        },
        required: ['sessions', 'current'],
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            `共 ${value.sessions.length} 个会话：`,
            ...value.sessions.slice(0, 40).map((row) => `${row.index}. ${row.title}（${row.workspace}${row.live ? ' ●' : ''}）`),
            value.current ? `当前绑定：${value.current}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ],
    },
    async execute(_rawArgs, exec) {
      const catalog = await channel.catalog();
      const current = channel.resolveTarget(exec) ?? '';
      return {
        sessions: catalog.map((row, index) => ({
          index: index + 1,
          sessionId: row.sessionId,
          title: row.title || '(无标题)',
          workspace: row.workspace,
          live: row.live,
        })),
        current,
      };
    },
    /** Read-only. */
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * `switch_dsh_session`: rebind the Feishu chat to another DSH session.
 * @param {import('./channel.js').FeishuChannel} channel - the live channel.
 * @returns {Record<string, unknown>} registry-ready tool definition.
 */
export function switchSessionTool(channel) {
  return {
    name: 'switch_dsh_session',
    description: SWITCH_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Index from list_dsh_sessions, an exact session id, or a distinctive part of the title.',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      // Wrapper required by the registry; see listSessionsTool.
      schema: {
        type: 'object',
        properties: {
          switched: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          workspace: { type: 'string' },
          detail: { type: 'string' },
          candidates: { type: 'array', items: { type: 'string' }, description: 'Ambiguous title matches, when any.' },
        },
        required: ['switched', 'detail'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    async execute(rawArgs, exec) {
      const args = rawArgs && typeof rawArgs === 'object' ? /** @type {Record<string, unknown>} */ (rawArgs) : {};
      const target = typeof args.target === 'string' ? args.target.trim() : '';
      const chatId = channel.resolveTarget(exec);
      if (!chatId) return { switched: false, detail: 'no Feishu conversation is bound yet' };
      if (!target) return { switched: false, detail: 'target is required: give an index, a title, or a session id' };
      const { match, candidates } = await channel.resolveSelector(target);
      if (!match) {
        if (candidates.length > 1) {
          return {
            switched: false,
            detail: `several sessions match "${target}"; ask the user which one`,
            candidates: candidates.slice(0, 10).map((row) => row.title || row.sessionId),
          };
        }
        return { switched: false, detail: `no session matches "${target}"; call list_dsh_sessions first` };
      }
      const binding = await channel.adoptSession(chatId, match);
      return {
        switched: true,
        sessionId: binding.sessionId,
        title: binding.title,
        workspace: binding.workspace,
        detail: `Feishu is now bound to ${binding.title || binding.sessionId} (${binding.workspace})`,
      };
    },
    /** Rebinding is a cheap, idempotent state change per chat. */
    isConcurrencySafe() {
      return true;
    },
  };
}

const GROUP_DESCRIPTION = [
  'Create a Feishu group chat and bind it to the current DSH conversation.',
  'Members are the union of `users`, the people who own this profile, and the bot itself;',
  'a follow-up read adds anyone the server refused, so the group is never left bot-only.',
  'Call this when the user says "建个群 / 开个新群 / 这个项目单独拉一个群".',
  'Works from any conversation: when the calling session is not bound to a Feishu chat yet, the new',
  'group is bound to that session itself, so later messages in the group land in the same session.',
  'Do NOT create groups by hand in Feishu: a hand-made group is unbound and its messages never reach this session.',
].join(' ');

/**
 * `create_feishu_group`: build a group, bind it to this conversation, and make sure
 * the bot is not alone in it.
 * @param {import('./channel.js').FeishuChannel} channel - the live channel.
 * @returns {Record<string, unknown>} registry-ready tool definition.
 */
export function createGroupTool(channel) {
  return {
    name: 'create_feishu_group',
    description: GROUP_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Group name (required). Add a distinguishing suffix so it does not collide with an existing group.',
        },
        origin: {
          type: 'string',
          description: 'Optional. One line explaining where this group came from; posted as the first message in the group.',
        },
        users: {
          type: 'array',
          description: 'Optional open_id list (ou_xxx) to invite. Omit to invite the profile owners only.',
          items: { type: 'string' },
        },
        chat_id: {
          type: 'string',
          description:
            'Optional existing group chat id (oc_…) to bind to this session instead of creating a new group. '
            + 'Use it when an earlier call created the group but failed to bind it.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          created: { type: 'boolean' },
          chat_id: { type: 'string' },
          members: { type: 'array', items: { type: 'string' } },
          detail: { type: 'string' },
        },
        required: ['created', 'detail'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    async execute(rawArgs, exec) {
      const args = rawArgs && typeof rawArgs === 'object' ? /** @type {Record<string, unknown>} */ (rawArgs) : {};
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) return { created: false, detail: 'a group name is required' };

      // 可选的「接管已有群」：传了 chat_id 就不再新建，只把这个群绑到当前会话。
      // 用途：上一次建群建成功了但绑定失败时，不必再建第二个同名群。
      const requestedChatId =
        typeof args.chat_id === 'string' && args.chat_id.trim().startsWith('oc_') ? args.chat_id.trim() : '';

      const chatId = channel.resolveTarget(exec);
      // 绑定的目标会话：优先用「当前 chat 已经绑的那个会话」，否则退回发起这次调用的会话本身。
      // exec.agent.id 就是 sessionId（见 runtime 的 chatForAgent 注释），所以网页端/桌面端
      // 这类还没绑飞书的会话也能建群，建完就在自己身上绑——用户在群里说话会回到同一个会话。
      const callerSessionId = exec?.agent?.id ? String(exec.agent.id) : '';
      const sessionId = (chatId ? channel.bindings?.[chatId]?.sessionId : undefined) || callerSessionId;
      if (!sessionId) return { created: false, detail: 'no session to bind: the tool call carried no agent id' };

      // 成员三路并集：显式传入 + 档案里的授权用户
      const explicit = Array.isArray(args.users)
        ? args.users.filter((u) => typeof u === 'string' && u.startsWith('ou_')) : [];
      const owners = profileOwners();
      const users = [...new Set([...explicit, ...owners])];

      // 幂等：同一会话下已有同名群就不重复建（建群是写操作，重试会堆群）
      const twins = Object.values(channel.bindings ?? {})
        .filter((row) => row && row.title === name && row.sessionId === sessionId);
      if (twins.length) {
        return {
          created: false,
          chat_id: twins[0].chatId,
          detail: `已存在同名群「${name}」（${twins[0].chatId}），未重复创建`,
        };
      }

      let env;
      let degraded = false;
      let newChatId = requestedChatId;
      if (!newChatId) {
        try {
          env = await channel.cli.createChat({ name, users });
        } catch (first) {
          // 带人建群失败最常见的原因是某个 open_id 对该 bot 不可见——整条命令会失败。
          // 降级：先建空群，再用 chat.members create（succeed-type 1 容错）把人补进去。
          if (!users.length) {
            return { created: false, detail: `group creation failed: ${String(first?.message ?? first)}` };
          }
          try {
            env = await channel.cli.createChat({ name, users: [] });
            degraded = true;
          } catch (second) {
            return {
              created: false,
              detail: `group creation failed even without members: ${String(second?.message ?? second)}`,
            };
          }
        }
        const data = /** @type {{ data?: Record<string, unknown> }} */ (env ?? {});
        newChatId = String(
          data?.data?.chat_id ?? data?.data?.open_chat_id ?? data?.chat_id ?? data?.open_chat_id ?? '',
        );
        if (!newChatId) return { created: false, detail: 'the CLI returned no chat_id; check the lark-cli output' };
      }

      // 绑定到发起它的会话。2026-12-13：宿主实际装配的是 runtime-v18，它的绑定入口是
      // adoptSession（会顺带激活会话、装 persona、起 follower），没有 bindChat；v19 反过来。
      // 两个都探测，谁在用就调谁，`title` 记群名（同名幂等判断靠它）。
      let workspace = '';
      try {
        const catalog = await channel.catalog();
        const row = catalog.find((entry) => String(entry?.sessionId) === sessionId);
        workspace = String(row?.workspace ?? '');
      } catch {
        /* 读不到会话目录不影响绑定结果 */
      }
      const adoptRow = { sessionId, title: name, workspace };
      if (typeof channel.adoptSession === 'function') {
        await channel.adoptSession(newChatId, adoptRow);
      } else if (typeof channel.bindChat === 'function') {
        await channel.bindChat(newChatId, sessionId, name);
        const record = channel.bindings?.[newChatId];
        if (record && workspace) {
          record.workspace = workspace;
          await channel.saveState?.();
        }
        // 会话如果本来不绑飞书（网页端/桌面端发起），persona 还没装过，这里补一次。
        channel.onBind?.(sessionId, newChatId);
      } else {
        return {
          created: false,
          chat_id: newChatId,
          detail: `群「${name}」已建好（${newChatId}），但这个运行时既没有 adoptSession 也没有 bindChat，没能绑定`,
        };
      }

      // 降级建出来的空群：先按名单补一次，再进下面的差集兜底
      if (degraded) {
        try {
          await channel.cli.addChatMembers({ chatId: newChatId, users });
        } catch {
          /* 下面的差集逻辑还会再试一次 */
        }
      }

      // 补拉兜底：读真实成员，差集补一次（幂等，失败不阻断建群）
      let members = users;
      try {
        const raw = await channel.cli.chatMembers({ chatId: newChatId });
        const listed = /** @type {{ data?: Record<string, unknown> }} */ (raw ?? {});
        const rows = Array.isArray(listed?.data?.users) ? listed.data.users : [];
        members = rows
          .map((row) => String(/** @type {Record<string, unknown>} */ (row)?.member_id ?? row?.open_id ?? ''))
          .filter((v) => v.startsWith('ou_'));
        const missing = users.filter((u) => !members.includes(u));
        if (missing.length) {
          await channel.cli.addChatMembers({ chatId: newChatId, users: missing });
          members = [...new Set([...members, ...missing])];
        }
      } catch {
        /* 读不到成员不影响建群结果 */
      }

      if (typeof args.origin === 'string' && args.origin.trim()) {
        try {
          await channel.cli.sendText({ chatId: newChatId, text: args.origin.trim().slice(0, 500) });
        } catch {
          /* 由来文字发不出去也不影响建群 */
        }
      }

      return {
        created: !requestedChatId,
        chat_id: newChatId,
        members,
        detail: `${requestedChatId ? '已接管' : '已建好'}群「${name}」（${newChatId}），已绑定到当前会话，成员 ${members.length} 人`,
      };
    },
    /** Creating a group is a side effect, but idempotent enough per name per chat. */
    isConcurrencySafe() {
      return false;
    },
  };
}