/**
 * Feishu channel — Client (Web UI) half: the settings page.
 *
 * This file is a browser module, not ESM. DSH's loader registers client plugins
 * through `window.__ModuleLoader__.load({ id, factory })` and hands the factory a
 * CommonJS-style `require` limited to platform seeds (React, the UI primitives).
 * The exported `apply(ctx)` then runs as a Cordis plugin, exactly like a Host row.
 *
 * Data path: the page talks to the Host half's own JSON API under
 * `/.dsh-feishu-plugin` with `fetch`. It deliberately does not use DSH's
 * `dsh-settings` namespace — that namespace is not reachable from a
 * profile-installed plugin here (its service object exposes no `register()`), so the
 * earlier attempt left the page with nothing to read.
 *
 * Visual language: raw elements styled with the app's `--dsw-alias-*` design tokens,
 * so the page sits inside the existing settings shell instead of beside it.
 */
window.__ModuleLoader__.load({
  // 2026-12-13：插件改名后这里必须同步。DSH 用 id 把客户端模块和已启用的插件行对应起来，
  // 名字对不上就不会挂载——表现为「设置里飞书整页消失」。
  id: 'dsh-feishu-group',
  factory: (require) => {
    const react = require('react');
    const h = react.createElement;

    /** Host API prefix; mirrors `lib/routes.js`. */
    const PREFIX = '/.dsh-feishu-plugin';

    /** Required platform service: the UI slot registry. */
    const inject = ['slots'];

    const css = `
.dsh-feishu{display:flex;flex-direction:column;gap:22px;max-width:680px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.dsh-feishu h2{margin:0;font-size:16px;font-weight:600;line-height:1.4}
.dsh-feishu p{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dsh-feishu-header{display:flex;flex-direction:column;gap:4px}
.dsh-feishu-lead{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.dsh-feishu-group{display:flex;flex-direction:column;gap:4px}
.dsh-feishu-group-title{font-size:12px;font-weight:600;line-height:1.5;color:var(--dsw-alias-label-secondary);padding-bottom:2px}
.dsh-feishu-card{display:flex;flex-direction:column;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);padding:4px 14px;background:var(--dsw-alias-bg-layer-2)}
.dsh-feishu-row{display:flex;justify-content:space-between;gap:16px;align-items:center;padding:12px 0}
.dsh-feishu-row-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-feishu-field{display:flex;flex-direction:column;gap:6px;padding:12px 0}
.dsh-feishu-field>label{font-size:13px;font-weight:500;line-height:1.5}
.dsh-feishu-row+.dsh-feishu-row,.dsh-feishu-field+.dsh-feishu-field,.dsh-feishu-field+.dsh-feishu-row,.dsh-feishu-row+.dsh-feishu-field{border-top:0.5px solid var(--dsw-alias-border-l2)}
.dsh-feishu-card>:first-child{padding-top:12px}
.dsh-feishu-card>:last-child{padding-bottom:12px}
.dsh-feishu-value{font-size:12px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all;text-align:right;max-width:60%}
.dsh-feishu-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer;transition:background 120ms ease}
.dsh-feishu-switch::after{content:'';display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);transition:transform 120ms ease}
.dsh-feishu-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary)}
.dsh-feishu-switch[aria-checked='true']::after{background:var(--dsw-alias-label-primary-foreground);transform:translateX(16px)}
.dsh-feishu-switch:disabled{cursor:default;opacity:.5}
.dsh-feishu-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-feishu-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm);font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer}
.dsh-feishu-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-feishu-button:disabled{cursor:not-allowed;opacity:.4}
.dsh-feishu-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.dsh-feishu-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.dsh-feishu-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.dsh-feishu-outline{border:0.5px solid var(--dsw-alias-border-l3)}
.dsh-feishu-field input[type='number'],.dsh-feishu-field input[type='text']{box-sizing:border-box;height:34px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);max-width:240px}
.dsh-feishu-field input[type='number']{max-width:104px}
.dsh-feishu-field textarea{box-sizing:border-box;padding:8px 12px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary);min-height:110px;resize:vertical}
.dsh-feishu-field input:focus-visible,.dsh-feishu-field textarea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.dsh-feishu-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px 0}
.dsh-feishu-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dsh-feishu-ok{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-success-primary)}
.dsh-feishu-error{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary)}
.dsh-feishu-warn{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-warn-primary)}
.dsh-feishu-code{margin:0;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto}
`;

    const tagId = 'dsh-feishu-plugin/FeishuSettings.css';

    /**
     * Install the page stylesheet once.
     * @returns {() => void} remover.
     */
    function installStyles() {
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-feishu-plugin';
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    /**
     * One JSON request against the channel's own routes.
     * @param {string} path - route path.
     * @param {object} [options] - fetch options.
     * @returns {Promise<any>} parsed body.
     */
    async function request(path, options) {
      const response = await fetch(path, {
        cache: 'no-store',
        ...options,
        headers: {
          accept: 'application/json',
          ...(options?.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options?.headers ?? {}),
        },
      });
      const raw = await response.text();
      let body;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = { error: raw.slice(0, 200) };
      }
      if (!response.ok) {
        const failure = new Error(body?.error ?? `HTTP ${response.status}`);
        failure.status = response.status;
        throw failure;
      }
      return body;
    }

    /**
     * One on/off row.
     * @param {{ label: string, hint?: string, checked: boolean, disabled?: boolean, warning?: string, onChange: (next: boolean) => void }} props - row.
     * @returns {any} element.
     */
    function SwitchRow(props) {
      return h(
        'div',
        { className: 'dsh-feishu-row' },
        h(
          'div',
          { className: 'dsh-feishu-row-text' },
          h('div', null, props.label),
          props.hint ? h('p', { className: 'dsh-feishu-hint' }, props.hint) : null,
          props.warning ? h('p', { className: 'dsh-feishu-warn' }, props.warning) : null,
        ),
        h('button', {
          type: 'button',
          role: 'switch',
          className: 'dsh-feishu-switch',
          'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.label,
          disabled: props.disabled === true,
          onClick: () => props.onChange(!props.checked),
        }),
      );
    }

    /**
     * One labelled input field.
     * @param {{ label: string, hint?: string, value: string|number, type?: string, placeholder?: string, disabled?: boolean, onChange: (next: string) => void }} props - field.
     * @returns {any} element.
     */
    function Field(props) {
      const common = {
        value: props.value ?? '',
        placeholder: props.placeholder ?? '',
        disabled: props.disabled === true,
        onChange: (event) => props.onChange(event.target.value),
      };
      return h(
        'div',
        { className: 'dsh-feishu-field' },
        h('label', null, props.label),
        props.type === 'textarea' ? h('textarea', common) : h('input', { ...common, type: props.type ?? 'text' }),
        props.hint ? h('p', { className: 'dsh-feishu-hint' }, props.hint) : null,
      );
    }

    /** The settings section. */
    function FeishuSettings() {
      const [state, setState] = react.useState({
        loading: true,
        busy: false,
        saved: false,
        error: '',
        status: null,
        settings: null,
        defaults: null,
        draft: null,
        diagnostics: null,
        showDiagnostics: false,
        connecting: false,
        testing: false,
        connect: null,
        testResult: null,
      });

      /**
       * Read status and settings together; the page needs both to render.
       * @returns {Promise<void>} resolves after the state update.
       */
      const load = react.useCallback(async () => {
        try {
          const [status, settings] = await Promise.all([request(`${PREFIX}/status`), request(`${PREFIX}/settings`)]);
          setState((prev) => ({
            ...prev,
            loading: false,
            error: '',
            status,
            settings: settings.settings,
            defaults: settings.defaults,
            draft: settings.settings,
          }));
        } catch (error) {
          setState((prev) => ({
            ...prev,
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      }, []);

      react.useEffect(() => {
        void load();
      }, [load]);

      /**
       * Change one draft field locally; nothing persists until Save.
       * @param {string} key - setting name.
       * @param {unknown} value - next value.
       */
      const edit = (key, value) => {
        setState((prev) => (prev.draft === null ? prev : { ...prev, draft: { ...prev.draft, [key]: value }, saved: false }));
      };

      /** Persist the draft. */
      const save = async () => {
        if (state.draft === null) return;
        setState((prev) => ({ ...prev, busy: true, saved: false, error: '' }));
        try {
          const result = await request(`${PREFIX}/settings`, { method: 'POST', body: JSON.stringify(state.draft) });
          setState((prev) => ({ ...prev, busy: false, saved: true, settings: result.settings, draft: result.settings }));
          // Reload the status too: `autoStart` changes the subscription immediately.
          const status = await request(`${PREFIX}/status`).catch(() => undefined);
          if (status !== undefined) setState((prev) => ({ ...prev, status }));
          setTimeout(() => setState((prev) => ({ ...prev, saved: false })), 2500);
        } catch (error) {
          setState((prev) => ({ ...prev, busy: false, error: error instanceof Error ? error.message : String(error) }));
        }
      };

      /** Restore every default locally; the user still confirms with Save. */
      const reset = () => {
        if (state.defaults === null) return;
        setState((prev) => ({ ...prev, draft: { ...state.defaults }, saved: false }));
      };

      /** Fetch the diagnostics payload on demand. */
      const loadDiagnostics = async () => {
        setState((prev) => ({ ...prev, showDiagnostics: true }));
        try {
          const diagnostics = await request(`${PREFIX}/diagnostics`);
          setState((prev) => ({ ...prev, diagnostics }));
        } catch (error) {
          setState((prev) => ({ ...prev, error: error instanceof Error ? error.message : String(error) }));
        }
      };

      /** 扫码创建专属飞书应用（后台跑 lark-cli config init --new）。 */
      const startConnect = async () => {
        setState((prev) => ({ ...prev, connecting: true, error: '' }));
        try {
          const result = await request(`${PREFIX}/connect/start`, { method: 'POST', body: '{}' });
          setState((prev) => ({ ...prev, connecting: false, connect: result }));
        } catch (error) {
          setState((prev) => ({ ...prev, connecting: false, error: error instanceof Error ? error.message : String(error) }));
        }
      };

      /** 测试连接：whoami + auth scopes。 */
      const testConnection = async () => {
        setState((prev) => ({ ...prev, testing: true, error: '' }));
        try {
          const result = await request(`${PREFIX}/test`, { method: 'POST', body: '{}' });
          setState((prev) => ({ ...prev, testing: false, testResult: result }));
        } catch (error) {
          setState((prev) => ({ ...prev, testing: false, error: error instanceof Error ? error.message : String(error) }));
        }
      };

      // 扫码流程轮询：pending 时每 2 秒查一次状态，done/failed 自动停
      react.useEffect(() => {
        const c = state.connect;
        if (!c || c.status !== 'pending') return;
        const timer = setInterval(async () => {
          try {
            const s = await request(`${PREFIX}/connect/status`);
            setState((prev) => ({ ...prev, connect: s }));
          } catch {
            /* 轮询失败忽略，下一拍再试 */
          }
        }, 2000);
        return () => clearInterval(timer);
      }, [state.connect && state.connect.status]);

      // 扫码完成 → 整页刷新（状态/设置都会变）
      react.useEffect(() => {
        if (state.connect && state.connect.status === 'done') {
          void load();
        }
      }, [state.connect && state.connect.status]);

      if (state.loading) {
        return h('div', { className: 'dsh-feishu' }, h('p', null, '正在读取飞书渠道状态…'));
      }
      if (state.draft === null) {
        return h(
          'div',
          { className: 'dsh-feishu' },
          h('h2', null, '飞书'),
          h('p', { className: 'dsh-feishu-error' }, `读取设置失败：${state.error || '未知错误'}`),
          h(
            'div',
            { className: 'dsh-feishu-actions' },
            h('button', { type: 'button', className: 'dsh-feishu-button dsh-feishu-outline', onClick: () => void load() }, '重试'),
          ),
        );
      }

      const draft = state.draft;
      const status = state.status ?? {};
      const defaults = state.defaults ?? {};

      return h(
        'div',
        { className: 'dsh-feishu' },
        h(
          'div',
          { className: 'dsh-feishu-header' },
          h('h2', null, '飞书'),
          h('p', { className: 'dsh-feishu-lead' }, '手机飞书私信 → DSH 会话；回复、图片、文件都通过本机的 lark-cli 发回飞书。'),
        ),

        h(
          'div',
          { className: 'dsh-feishu-group' },
          h('div', { className: 'dsh-feishu-group-title' }, '渠道'),
          h(
            'div',
            { className: 'dsh-feishu-card' },
            h(SwitchRow, {
              label: '开机自动订阅飞书事件',
              hint: '关掉后插件启动时不连接飞书；在飞书里发 /enable 可以立刻开回来。',
              checked: draft.autoStart === true,
              disabled: state.busy,
              onChange: (next) => edit('autoStart', next),
            }),
            h('div', { className: 'dsh-feishu-row' }, h('div', null, '订阅状态'), h('div', { className: 'dsh-feishu-value' }, status.active ? '已订阅' : '未订阅')),
            h('div', { className: 'dsh-feishu-row' }, h('div', null, 'CLI 路径'), h('div', { className: 'dsh-feishu-value' }, status.cliPath ?? '—')),
            h('div', { className: 'dsh-feishu-row' }, h('div', null, '绑定聊天数'), h('div', { className: 'dsh-feishu-value' }, String(status.chats ?? 0))),
            h(
              'div',
              { className: 'dsh-feishu-row' },
              h('div', null, '新会话工作区'),
              h('div', { className: 'dsh-feishu-value' }, status.workspace ? String(status.workspace.title) : '（未解析）'),
            ),
            h(
              'div',
              { className: 'dsh-feishu-row' },
              h('div', null, '连接飞书'),
              h(
                'div',
                { className: 'dsh-feishu-value' },
                state.connect
                  ? state.connect.status === 'done'
                    ? '✅ 已创建，建议点「测试连接」确认'
                    : state.connect.status === 'failed'
                      ? `❌ 失败：${state.connect.error || '未知'}`
                      : state.connect.url
                        ? '⏳ 等待扫码确认…'
                        : '⏳ 正在生成二维码…'
                  : '未连接',
              ),
            ),
            state.connect && state.connect.url
              ? h(
                  'p',
                  { className: 'dsh-feishu-hint' },
                  '用飞书手机端打开这个链接确认：',
                  h('br'),
                  h('a', { href: state.connect.url, target: '_blank', rel: 'noreferrer' }, state.connect.url),
                )
              : null,
            h(
              'div',
              { className: 'dsh-feishu-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-feishu-button dsh-feishu-primary',
                  disabled: state.connecting || (state.connect && state.connect.status === 'pending'),
                  onClick: () => void startConnect(),
                },
                state.connecting ? '启动中…' : '扫码创建专属飞书应用',
              ),
              h(
                'button',
                { type: 'button', className: 'dsh-feishu-button dsh-feishu-outline', disabled: state.testing, onClick: () => void testConnection() },
                state.testing ? '测试中…' : '测试连接',
              ),
            ),
            state.testResult
              ? h('pre', { className: 'dsh-feishu-code' }, JSON.stringify(state.testResult, null, 2))
              : null,
          ),
        ),

        h(
          'div',
          { className: 'dsh-feishu-group' },
          h('div', { className: 'dsh-feishu-group-title' }, '对话'),
          h(
            'div',
            { className: 'dsh-feishu-card' },
            h(Field, {
              label: '手机人格提示词',
              type: 'textarea',
              value: draft.presenceNote,
              disabled: state.busy,
              hint: '会作为 agent 的人格提示段，也会加在每条飞书消息前面。留空则回到默认文本。',
              onChange: (next) => edit('presenceNote', next),
            }),
            h(
              'div',
              { className: 'dsh-feishu-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-feishu-button dsh-feishu-outline',
                  disabled: state.busy,
                  onClick: () => edit('presenceNote', defaults.presenceNote ?? ''),
                },
                '恢复默认人格',
              ),
            ),
            h(Field, {
              label: '单条回复最大字数',
              type: 'number',
              value: draft.maxReplyChars,
              disabled: state.busy,
              hint: '超过这个长度的回复会分条发送。200 到 20000。',
              onChange: (next) => edit('maxReplyChars', next),
            }),
            h(Field, {
              label: '回合合并兜底（毫秒）',
              type: 'number',
              value: draft.mergeWindowMs,
              disabled: state.busy,
              hint: '一个回合迟迟没有结束信号时，多久把已生成的文字合并发出。1000 到 600000。',
              onChange: (next) => edit('mergeWindowMs', next),
            }),
            h(Field, {
              label: '重连静默（毫秒）',
              type: 'number',
              value: draft.settleMs,
              disabled: state.busy,
              hint: '回复流断开后等待多久再重连。0 到 30000。',
              onChange: (next) => edit('settleMs', next),
            }),
          ),
        ),

        h(
          'div',
          { className: 'dsh-feishu-group' },
          h('div', { className: 'dsh-feishu-group-title' }, '会话与权限'),
          h(
            'div',
            { className: 'dsh-feishu-card' },
            h(Field, {
              label: '新会话工作目录',
              value: draft.workspacePath,
              disabled: state.busy,
              placeholder: '例如 D:\\notes',
              hint: '留空则使用 $DSH_HOME/feishu。改这里只影响之后新建的会话。',
              onChange: (next) => edit('workspacePath', next),
            }),
            h(Field, {
              label: '允许的聊天 ID',
              value: draft.allowedChatIds,
              disabled: state.busy,
              placeholder: '例如 oc_xxx, oc_yyy（留空 = 全部拒绝）',
              hint: '只接收这些飞书聊天的消息（私聊或群）。多个用逗号或空格分隔，填 chat id（oc_ 开头）。留空表示拒绝所有入站——必须先填你自己的聊天才能用。',
              onChange: (next) => edit('allowedChatIds', next),
            }),
            h(SwitchRow, {
              label: '在飞书上回答弹窗',
              hint: '需要你确认的操作和选择题会发到飞书（编号选项），桌面不再弹窗；未绑定飞书的会话仍在桌面回答。',
              checked: draft.answerOnPhone === true,
              disabled: state.busy,
              onChange: (next) => edit('answerOnPhone', next),
            }),
            h(SwitchRow, {
              label: '新会话使用完全权限',
              hint: '开启后，从飞书新建的会话直接拿到完全文件权限，并且不再弹审批——手机用户不会卡在看不清的弹窗上。代价是那个会话里 agent 不再征求你同意。默认关。',
              warning: draft.fullAccessForNewSessions === true ? '已开启：飞书新建的会话里 agent 不再询问就动手。' : '',
              checked: draft.fullAccessForNewSessions === true,
              disabled: state.busy,
              onChange: (next) => edit('fullAccessForNewSessions', next),
            }),
            h(SwitchRow, {
              label: '允许非绑定会话推送',
              hint: '开启后，没有绑定飞书聊天的会话也能调用 send_to_feishu；只在只有一个飞书聊天时生效，有多个时仍然拒绝，避免发错人。',
              warning: draft.allowCrossSessionNotify === true ? '已开启：无关会话的输出可能被发到这个飞书聊天。' : '',
              checked: draft.allowCrossSessionNotify === true,
              disabled: state.busy,
              onChange: (next) => edit('allowCrossSessionNotify', next),
            }),
          ),
        ),

        state.error ? h('p', { className: 'dsh-feishu-error' }, state.error) : null,
        state.saved ? h('p', { className: 'dsh-feishu-ok' }, '已保存') : null,

        h(
          'div',
          { className: 'dsh-feishu-actions' },
          h(
            'button',
            { type: 'button', className: 'dsh-feishu-button dsh-feishu-primary', disabled: state.busy, onClick: () => void save() },
            state.busy ? '保存中…' : '保存',
          ),
          h('button', { type: 'button', className: 'dsh-feishu-button dsh-feishu-outline', disabled: state.busy, onClick: reset }, '全部恢复默认'),
          h('button', { type: 'button', className: 'dsh-feishu-button', disabled: state.busy, onClick: () => void loadDiagnostics() }, state.showDiagnostics ? '刷新诊断' : '查看诊断'),
        ),

        state.showDiagnostics
          ? h(
              'div',
              { className: 'dsh-feishu-group' },
              h('div', { className: 'dsh-feishu-group-title' }, '诊断'),
              h(
                'div',
                { className: 'dsh-feishu-card' },
                h('div', { className: 'dsh-feishu-row' }, h('div', null, '日志文件'), h('div', { className: 'dsh-feishu-value' }, state.diagnostics?.logFile ?? '—')),
                h('div', { className: 'dsh-feishu-row' }, h('div', null, '状态文件'), h('div', { className: 'dsh-feishu-value' }, state.diagnostics?.stateFile ?? '—')),
                h(
                  'div',
                  { className: 'dsh-feishu-row' },
                  h('div', null, '会话目录'),
                  h('div', { className: 'dsh-feishu-value' }, state.diagnostics?.sessions === null || state.diagnostics?.sessions === undefined ? '—' : `${state.diagnostics.sessions} 个会话`),
                ),
                h(
                  'div',
                  { className: 'dsh-feishu-field' },
                  h('label', null, '身份'),
                  h(
                    'div',
                    { className: 'dsh-feishu-value', style: { textAlign: 'left', maxWidth: '100%' } },
                    state.diagnostics?.identity
                      ? `identity=${String(state.diagnostics.identity.identity ?? '?')} token=${String(state.diagnostics.identity.tokenStatus ?? '?')} app=${String(state.diagnostics.identity.appId ?? '?')}`
                      : '读取中…',
                  ),
                ),
                h(
                  'div',
                  { className: 'dsh-feishu-field' },
                  h('label', null, '日志尾部'),
                  h('pre', { className: 'dsh-feishu-code' }, (state.diagnostics?.tail ?? []).join('\n') || '（暂无日志）'),
                ),
              ),
            )
          : null,
      );
    }

    /**
     * Register the settings page.
     * @param {any} ctx - the client plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => {
        const removeStyles = installStyles();
        const disposeSection = ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'feishu',
              order: 42,
              label: () => '飞书',
              inject: () => ({}),
            },
            FeishuSettings,
          ),
        );
        // A throw inside the page is invisible to the Host; reporting it is the only
        // way a broken boot leaves a trace anywhere.
        const onError = (event) => {
          void fetch(`${PREFIX}/client-error`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scope: 'settings-page',
              message: String(event?.message ?? event?.reason ?? 'unknown'),
              stack: String(event?.error?.stack ?? ''),
            }),
          }).catch(() => {});
        };
        if (typeof window !== 'undefined') {
          window.addEventListener('error', onError);
          window.addEventListener('unhandledrejection', onError);
        }
        return () => {
          if (typeof disposeSection === 'function') disposeSection();
          if (typeof window !== 'undefined') {
            window.removeEventListener('error', onError);
            window.removeEventListener('unhandledrejection', onError);
          }
          removeStyles();
        };
      });
    }

    return { name: 'feishu', inject, apply };
  },
});
