/**
 * Route contract between the Host half and the settings page.
 *
 * The page is a browser module: it cannot call Host services directly, and DSH's
 * `dsh-settings` namespace is unusable from a profile-installed plugin here. So the
 * Host owns a small JSON API on the DSH web server and the page talks to it with
 * `fetch`, which is the same arrangement the reference channel plugin uses.
 *
 * Every route is under one prefix so a single `webServer.register({ kind: 'prefix' })`
 * covers the whole API.
 *
 * @module dsh-feishu-plugin/routes
 */

/** Route prefix registered on the DSH web server. */
export const ROUTE_PREFIX = '/.dsh-feishu-plugin';

/** `GET` — channel status: subscription, workspace, bindings, CLI identity. */
export const ROUTE_STATUS = `${ROUTE_PREFIX}/status`;

/** `GET` — effective settings plus their defaults; `POST` a patch to change them. */
export const ROUTE_SETTINGS = `${ROUTE_PREFIX}/settings`;

/** `POST { enabled }` — subscribe or unsubscribe the channel. */
export const ROUTE_TOGGLE = `${ROUTE_PREFIX}/toggle`;

/** `GET` — log paths, log tail, and the boot probe results. */
export const ROUTE_DIAGNOSTICS = `${ROUTE_PREFIX}/diagnostics`;

/** `POST` — reload the workspace list and session catalog (the page's refresh). */
export const ROUTE_REFRESH = `${ROUTE_PREFIX}/refresh`;

/** `POST { scope, message, stack }` — record a client-side failure in the host log. */
export const ROUTE_CLIENT_ERROR = `${ROUTE_PREFIX}/client-error`;

/** `POST` — 扫码创建专属飞书应用（后台跑 `lark-cli config init --new`，返回验证链接）。 */
export const ROUTE_CONNECT_START = `${ROUTE_PREFIX}/connect/start`;

/** `GET` — 扫码创建流程的状态：pending(带 url)/done/failed。 */
export const ROUTE_CONNECT_STATUS = `${ROUTE_PREFIX}/connect/status`;

/** `POST` — 测试连接：whoami + auth scopes。 */
export const ROUTE_TEST_CONNECTION = `${ROUTE_PREFIX}/test`;

/** Every route the prefix handler serves. */
export const ALL_ROUTES = [
  ROUTE_STATUS,
  ROUTE_SETTINGS,
  ROUTE_TOGGLE,
  ROUTE_DIAGNOSTICS,
  ROUTE_REFRESH,
  ROUTE_CLIENT_ERROR,
  ROUTE_CONNECT_START,
  ROUTE_CONNECT_STATUS,
  ROUTE_TEST_CONNECTION,
];
