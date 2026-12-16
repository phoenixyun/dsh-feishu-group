/**
 * 通知中枢：一个 chat 只有一条出站流水线，一张活动卡片。
 *
 * 为什么需要它（2026-12-13）：此前有两个互不知情的写入者——
 *   1. `followLoop` 的 pushOnce：正文流，自己 new / patch 卡片；
 *   2. `deliverToTurnCard`：agent 主动发言/发文件时，读 current-turn.json 猜「本轮有没有卡」。
 * 两者各自决定要不要新建，于是同一句话可能被发两遍；后来又打了「5 分钟内接管」的时间补丁，
 * 长任务静默超过 5 分钟就失效，崩溃残留的 settled:false 还会让下一轮覆盖上一轮的卡片。
 *
 * 这里的取舍：判断权收归一处。所有出站内容排进同一队列，中枢持有
 * `{ cardId, text }` 这份**内存状态**，决定并进活动卡还是新建；轮次边界由
 * `finish()` 显式给出，不猜时间、不看时钟。
 *
 * 纯逻辑：不碰文件、不碰进程，传输由调用方注入，所以可以离线单测。
 *
 * @module dsh-feishu-group/notify-center
 */

import { formatTokenUsage } from './token-usage.js';

/** 单条上限时保留尾部的提示。 */
const TRUNCATE_MARKER = '\n\n……（已超出单条上限，后略）\n\n';

/** 流式过程中只看最近一段时的提示（注意力窗口）。 */
const WINDOW_MARKER = '\n\n……（以上已折叠，只显示最近一段）\n\n';

/**
 * 把累积文本截到上限，保留尾部（最新内容优先）。
 * @param {string} text - accumulated text.
 * @param {number} limit - max characters.
 * @param {string} [marker] - 折叠提示语，流式窗口与单条上限用不同措辞。
 * @returns {string} text within the limit.
 */
export function clampText(text, limit, marker = TRUNCATE_MARKER) {
  if (text.length <= limit) return text;
  const keep = Math.max(0, limit - marker.length);
  // 折叠提示必须真的写进去：之前只截了尾部、丢了提示，用户看不出内容被折叠过。
  return marker + text.slice(text.length - keep);
}

/**
 * 建一个通知中枢。
 *
 * @param {object} options - wiring.
 * @param {(request: { chatId: string, text: string, title?: string, status?: string, template?: string }) => Promise<string | undefined>} options.sendCard - create one card, return its id.
 * @param {(request: { messageId: string, text: string, title?: string, status?: string, template?: string }) => Promise<unknown>} options.patchCard - update a card in place.
 * @param {(request: { chatId: string, files: readonly unknown[], text?: string }) => Promise<unknown>} options.sendMedia - deliver files as their own message.
 * @param {(line: string) => void} [options.log] - diagnostic sink.
 * @param {number} [options.editThrottleMs] - 两次 patch 之间的最小间隔（流式节流）。
 * @param {number} [options.maxReplyChars] - 单张卡片正文上限。
 * @param {number} [options.windowChars] - 流式过程中只显示最近多少字（注意力窗口）；收尾时用满 maxReplyChars。
 * @param {{ set: Function, clear: Function }} [options.timers] - 可注入的定时器（测试用）。
 * @param {string} [options.title] - 卡片标题。
 * @param {(snapshot: { chatId: string, cardId: string | undefined, text: string, settled: boolean }) => void} [options.onChange] - 每次落地后回调（镜像用）。
 * @returns {object} the center.
 */
export function createNotifyCenter(options) {
  const {
    sendCard,
    patchCard,
    sendMedia,
    log = () => {},
    editThrottleMs = 900,
    maxReplyChars = 3500,
    windowChars = 1200,
    timers = { set: setTimeout, clear: clearTimeout },
    title = 'DSH',
    onChange = () => {},
  } = options;

  /** @type {Map<string, object>} per-chat state */
  const chats = new Map();

  /**
   * 取（或建）一条 chat 的状态。
   * @param {string} chatId - chat identity.
   * @returns {object} state.
   */
  function stateOf(chatId) {
    let state = chats.get(chatId);
    if (!state) {
      state = {
        chatId,
        cardId: undefined,
        text: '',
        flushedText: '',
        settled: false,
        chain: Promise.resolve(),
        timer: undefined,
        pendingFinal: false,
        /** 上一段是不是独立块（工具进度/附件配文）：下一段正文要先空一行 */
        lastBlock: false,
        /** 还没产生正文时卡片上显示的占位（收到消息就开卡，让用户立刻有反馈） */
        placeholder: '',
        /**
         * 最近一段「助手正文」。收尾时卡片只显示它（用户要求：思考/中间过程不留在最终卡片里，
         * 只留最终结论），流式过程中仍按注意力窗口显示累积内容。
         */
        lastAssistantText: '',
        /**
         * 流式时**只显示这一段**（最近一段），下一段出现时它整体被替换。
         * 2026-12-13 用户明确要求：「2 出现的时候 1 应该消失」——不是把历史堆在卡上。
         */
        currentSegment: '',
        /**
         * 本轮模型用量累计（token）。由 followLoop 在每条带 usage 的 assistant/message 上更新；
         * 渲染时格式化后永远贴在卡片正文最尾部（不参与正文截断），收尾后清零。
         */
        usage: undefined,
        /** 上一次真正写到卡片上的页脚（判断「只有用量变了」也要 patch）。 */
        flushedUsage: '',
        patches: 0,
        cards: 0,
      };
      chats.set(chatId, state);
    }
    return state;
  }

  /**
   * 卡片外观：整轮标题固定，状态行随收尾变化。
   * @param {boolean} settled - whether the turn is finished.
   * @returns {{ title: string, status: string, template: string }} card meta.
   */
  function meta(settled) {
    return {
      title,
      status: settled ? '已完成' : '生成中…',
      template: settled ? 'green' : 'blue',
    };
  }

  /**
   * 真正落地一次：没卡就建，有卡就 patch。
   *
   * patch 失败（卡片被撤回/过期）时丢掉 cardId 并**保留 text**，下一次 flush 用完整正文
   * 新建一张——宁可重建，也不要把已经说过的内容抹掉。
   * @param {object} state - chat state.
   * @param {boolean} final - whether this is the收尾 patch.
   * @returns {Promise<void>} resolves after the write settles.
   */
  /**
   * 当前该渲染成什么：流式只看当前段（或占位），收尾只看最终结论。
   * @param {object} state - chat state.
   * @param {boolean} final - whether this is the收尾 patch.
   * @returns {string} text to render (before clamping).
   */
  function renderSource(state, final) {
    if (final) return state.lastAssistantText || state.currentSegment || state.text || state.placeholder;
    return state.currentSegment || state.placeholder || state.text;
  }

  async function writeOnce(state, final) {
    const settled = final ? true : state.settled;
    // 流式过程中只显示最近一段（注意力窗口），收尾时才用满单条上限。
    // 2026-12-13 用户要求：全量叠加到卡片后，超过一定长度就让前面消失。
    const limit = final ? maxReplyChars : Math.min(maxReplyChars, windowChars);
    // 收尾时只写「最近一段助手正文」：思考与中间过程不留在最终卡片里。
    // 没有助手正文（例如整轮只有工具进度）时退回累积正文。
    const source = renderSource(state, final);
    const body = clampText(source, limit, final ? TRUNCATE_MARKER : WINDOW_MARKER);
    // 用户要求（2026-12-16）：每条回复卡片尾部都带本轮 token 信息。
    // 页脚在正文截断之后才拼上去，所以即使正文很长被折叠，用量也不会被截掉。
    const footer = formatTokenUsage(state.usage);
    const rendered = footer ? `${body}\n\n${footer}` : body;
    const cardMeta = meta(settled);
    if (!state.cardId) {
      const id = await sendCard({ chatId: state.chatId, text: rendered, ...cardMeta });
      if (!id) throw new Error('sendCard returned no message id');
      state.cardId = id;
      state.cards += 1;
    } else {
      await patchCard({ messageId: state.cardId, text: rendered, ...cardMeta });
      state.patches += 1;
    }
    state.flushedText = renderSource(state, final);
    state.flushedUsage = footer;
    onChange({ chatId: state.chatId, cardId: state.cardId, text: rendered, settled });
  }

  /**
   * 排一次 flush（同一 chat 串行，保证顺序）。
   * @param {string} chatId - chat identity.
   * @param {boolean} final - whether this is the收尾 patch.
   * @returns {Promise<void>} resolves after this flush.
   */
  function enqueue(chatId, final) {
    const state = stateOf(chatId);
    state.chain = state.chain.then(async () => {
      // 渲染用的正文：流式看当前段、收尾看最终结论（与 writeOnce 用同一套来源）。
      const pending = renderSource(state, final);
      const pendingUsage = formatTokenUsage(state.usage);
      // 正文或页脚任一变化都要重写；否则最后一条 usage 到了但正文没变时，页脚不会更新。
      const changed = pending !== state.flushedText || pendingUsage !== state.flushedUsage;
      // 没新内容又不收尾 → 什么都不做；收尾时即使正文没变，也要把「已完成」写上去。
      if (!changed && !final) return;
      if (final && !changed && !state.cardId) return;
      try {
        await writeOnce(state, final);
        if (final) {
          log(`[notify] chat ${chatId} finished: cards=${state.cards} patches=${state.patches} chars=${state.text.length}`);
          // 计数按轮统计，收尾后清零，否则日志里会累加成「这轮 4 张卡」的假象。
          state.cards = 0;
          state.patches = 0;
          // 收尾后清空活动卡片：下一轮从新卡开始，不靠时间也不靠轮次 id。
          state.cardId = undefined;
          state.text = '';
          state.flushedText = '';
          state.settled = false;
          state.lastBlock = false;
          state.lastAssistantText = '';
          state.currentSegment = '';
          state.usage = undefined;
          state.flushedUsage = '';
          onChange({ chatId, cardId: undefined, text: '', settled: true });
        }
      } catch (error) {
        state.cardId = undefined;
        log(`[notify] write failed for ${chatId}: ${String(error?.message ?? error)}`);
      }
    });
    return state.chain;
  }

  /**
   * 排一次节流 flush：窗口内多次 append 只 patch 一次。
   * @param {string} chatId - chat identity.
   * @returns {void}
   */
  function schedule(chatId) {
    const state = stateOf(chatId);
    if (state.timer !== undefined) return;
    state.timer = timers.set(() => {
      state.timer = undefined;
      void enqueue(chatId, state.pendingFinal);
      state.pendingFinal = false;
    }, editThrottleMs);
  }

  /**
   * 追加正文增量（assistant 的流式片段，直接拼接，不加分隔符）。
   * @param {string} chatId - chat identity.
   * @param {string} delta - text fragment.
   * @returns {void}
   */
  function appendDelta(chatId, delta) {
    const body = String(delta ?? '');
    if (!body) return;
    const state = stateOf(chatId);
    // 上一段是独立块（工具进度/配文）时，正文要另起一行，否则会粘成「…文件结论：」
    if (state.lastBlock && state.text) state.text += '\n\n';
    state.lastBlock = false;
    state.text += body;
    // 增量属于「助手正文」这一段：收尾时卡片只留它。
    state.lastAssistantText += body;
    state.currentSegment += body;
    schedule(chatId);
  }

  /**
   * 追加一段独立内容（工具进度、附件配文），与已有正文用空行分隔。
   * @param {string} chatId - chat identity.
   * @param {string} text - block of text.
   * @returns {void}
   */
  function appendBlock(chatId, text) {
    const body = String(text ?? '').trim();
    if (!body) return;
    const state = stateOf(chatId);
    state.text = state.text ? `${state.text}\n\n${body}` : body;
    state.lastBlock = true;
    // 这是「助手正文」的一段：收尾时卡片只留最近这一段（最终结论），中间过程不进最终卡片。
    state.lastAssistantText = body;
    // 流式视图只显示这一段：上一段随即被替换掉。
    state.currentSegment = body;
    schedule(chatId);
  }

  /**
   * 把「正在思考」的内容作为当前段显示。
   *
   * 用户要看到思考在发生（之前完全看不到），但最终卡片不能留它：
   * 一旦正文出现，当前段被正文替换；收尾只写最终结论。
   * @param {string} chatId - chat identity.
   * @param {string} text - accumulated thinking text.
   * @returns {void}
   */
  function setThinking(chatId, text) {
    const body = String(text ?? '').trim();
    const state = stateOf(chatId);
    // 只看思考的尾部：思考通常很长，且用户关心的是「正在想什么」。
    state.currentSegment = body ? `💭 思考中…\n${body.slice(-Math.max(200, windowChars - 40))}` : '';
    schedule(chatId);
  }

  /**
   * 立刻投递一段内容并等它落到卡片上（工具调用用：返回时卡片已经是新的）。
   * @param {string} chatId - chat identity.
   * @param {string} text - block of text.
   * @returns {Promise<{ delivered: boolean, detail: string }>} outcome.
   */
  async function post(chatId, text) {
    const body = String(text ?? '').trim();
    if (!body) return { delivered: false, detail: 'nothing to say' };
    const state = stateOf(chatId);
    state.text = state.text ? `${state.text}\n\n${body}` : body;
    state.lastBlock = true;
    // 工具进度也算「当前这一段」：它出现，前一段随之消失。
    state.currentSegment = body;
    if (state.timer !== undefined) {
      timers.clear(state.timer);
      state.timer = undefined;
    }
    await enqueue(chatId, false);
    return {
      delivered: Boolean(state.cardId),
      detail: `merged into the turn card (${state.text.length} chars)`,
    };
  }

  /**
   * 发文件：配文并进活动卡片，文件本身单独发一条（飞书不能把附件塞进卡片正文）。
   * @param {string} chatId - chat identity.
   * @param {{ files: readonly unknown[], text?: string }} request - files and optional caption.
   * @returns {Promise<{ delivered: number }>} how many files were handed to Feishu.
   */
  async function media(chatId, request) {
    const state = stateOf(chatId);
    if (request.text) {
      state.text = state.text ? `${state.text}\n\n${String(request.text).trim()}` : String(request.text).trim();
      state.lastBlock = true;
      state.currentSegment = String(request.text).trim();
    }
    if (state.timer !== undefined) {
      timers.clear(state.timer);
      state.timer = undefined;
    }
    await enqueue(chatId, false);
    await sendMedia({ chatId, files: request.files });
    return { delivered: request.files.length };
  }

  /**
   * 更新本轮累计 token 用量；下一次 flush（或收尾）时渲染到卡片尾部。
   * @param {string} chatId - chat identity.
   * @param {object | undefined | null} usage - accumulated usage for this turn.
   * @returns {void}
   */
  function setUsage(chatId, usage) {
    const state = stateOf(chatId);
    state.usage = usage ?? undefined;
    schedule(chatId);
  }

  /**
   * 收尾：把「已完成」写上去，然后清空活动卡片。
   * @param {string} chatId - chat identity.
   * @returns {Promise<void>} resolves after the final patch.
   */
  async function finish(chatId) {
    const state = stateOf(chatId);
    if (state.timer !== undefined) {
      timers.clear(state.timer);
      state.timer = undefined;
    }
    state.settled = false;
    await enqueue(chatId, true);
  }

  /**
   * 立刻开一张占位卡片：收到消息就调用，用户在一秒内看到「已收到」，
   * 不必等第一个正文块（工具链很长时更要紧）。已有活动卡片时只换占位文案，不新建。
   * @param {string} chatId - chat identity.
   * @param {string} placeholder - 还没正文时显示的文案。
   * @returns {Promise<void>} resolves after the placeholder is on screen.
   */
  async function open(chatId, placeholder = '已收到，正在处理…') {
    const state = stateOf(chatId);
    state.placeholder = String(placeholder ?? '') || '已收到，正在处理…';
    if (state.timer !== undefined) {
      timers.clear(state.timer);
      state.timer = undefined;
    }
    // 有正文时占位文案用不上，等下一次 flush 自然覆盖即可。
    if (state.text) return;
    await enqueue(chatId, false);
  }

  /**
   * 诊断视图：活动卡片、累计字数、patch 次数。
   * @param {string} chatId - chat identity.
   * @returns {object} snapshot.
   */
  function view(chatId) {
    const state = chats.get(chatId);
    if (!state) return { chatId, cardId: null, chars: 0, patches: 0, cards: 0 };
    return {
      chatId,
      cardId: state.cardId ?? null,
      chars: state.text.length,
      patches: state.patches,
      cards: state.cards,
    };
  }

  return { open, appendDelta, appendBlock, post, media, setThinking, setUsage, finish, view };
}
