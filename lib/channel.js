/**
 * Versioned entry point for the channel implementation.
 *
 * Why this indirection exists: DSH has module hot-reload disabled by default
 * (`hmr` is a disabled row), so once the Loader imports a module file, Node's ESM
 * cache pins those exact bytes for the life of the app process. Re-enabling the
 * plugin does NOT pick up edits to an already-imported file.
 *
 * Importing through this shim keeps the stable module ids (`channel.js`,
 * `tools.js`) that the rest of the package and its tests use, while letting a
 * source change take effect after a plugin toggle:
 *
 *   1. copy the current `runtime-vN.js` to `runtime-v(N+1).js`;
 *   2. bump {@link RUNTIME_MODULE} below.
 *
 * `tools.js` imports this same shim, so both halves always share one class.
 * `test/smoke.mjs` fails when a shim points at a file that does not exist.
 *
 * @module dsh-feishu-plugin/channel
 */

/** The implementation module currently in effect. Bump when the implementation changes. */
export const RUNTIME_MODULE = './runtime-v23.js';

/** Every symbol the channel implementation exposes. */
export const runtime = await import(RUNTIME_MODULE);

export const RUNTIME_VERSION = runtime.RUNTIME_VERSION;
export const FeishuChannel = runtime.FeishuChannel;
export const assistantText = runtime.assistantText;
export const delay = runtime.delay;
export const randomId = runtime.randomId;
export const describeError = runtime.describeError;
export const describeDelivery = runtime.describeDelivery;
