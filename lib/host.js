/**
 * Stable entry point for the Feishu channel Host plugin.
 *
 * This file intentionally holds no implementation. DSH's Loader pins the bytes it
 * first imported for the whole app process — module hot reload does not cover a
 * plugin's own files — so editing an implementation file in place has no effect
 * until the process restarts. A stable shim plus a version-numbered implementation
 * module gives an edit a fresh module id, which is what makes it loadable again:
 *
 *   1. copy the current `host-vN.js` to `host-v(N+1).js` and bump its
 *      `HOST_VERSION`, then point {@link HOST_MODULE} at it;
 *   2. restart DSH. The shim itself is pinned too, so a plugin toggle replays the
 *      cached shim even though its text on disk has changed;
 *   3. `node scripts/bump-version.mjs` performs steps 1 for both module families in
 *      one command.
 *
 * The same pattern and rationale apply to `channel.js` → `runtime-vN.js`.
 * `test/smoke.mjs` fails when a shim points at a file that does not exist.
 *
 * @module dsh-feishu-plugin
 */

/** The implementation module currently in effect. Bump when the implementation changes. */
export const HOST_MODULE = './host-v24.js';

/** Load the versioned implementation. */
const implementation = await import(HOST_MODULE);

/** Implementation revision, in lockstep with {@link HOST_MODULE}. */
export const HOST_VERSION = implementation.HOST_VERSION;

/** Cordis plugin name. */
export const name = implementation.name;

/** Services this row reads from the running composition. */
export const inject = implementation.inject;

/** Defaults for every configuration field. */
export const DEFAULT_CONFIG = implementation.DEFAULT_CONFIG;

/** Merge one raw config object over the defaults. */
export const resolveConfig = implementation.resolveConfig;

/** Prompt-section name carrying the Feishu framing. */
export const CHANNEL_SECTION = implementation.CHANNEL_SECTION;

/**
 * Mount the channel.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin fiber context.
 * @param {Record<string, unknown>} [rawConfig] - the entry's configured value.
 * @returns {void}
 */
export const apply = implementation.apply;
