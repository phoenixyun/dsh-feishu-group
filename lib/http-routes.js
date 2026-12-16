/**
 * The Host half of the settings page: one JSON API on the DSH web server.
 *
 * Registered as a single prefix route so the whole API is one disposer. Handlers are
 * thin: they validate a request body, call the channel, and serialize the result.
 * No handler may throw to the transport — a JSON error with a message is what the
 * page can show, while a rejected request looks like a dead page.
 *
 * @module dsh-feishu-plugin/http-routes
 */
import { readSettingsPatch, settingsForPage } from './settings-store.js';
import { ALL_ROUTES, ROUTE_CLIENT_ERROR, ROUTE_CONNECT_START, ROUTE_CONNECT_STATUS, ROUTE_DIAGNOSTICS, ROUTE_PREFIX, ROUTE_REFRESH, ROUTE_SETTINGS, ROUTE_STATUS, ROUTE_TEST_CONNECTION, ROUTE_TOGGLE } from './routes.js';

/** Largest request body the API accepts; every route takes a small JSON object. */
const MAX_BODY_BYTES = 32 * 1024;

/**
 * Send one JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable value.
 * @returns {void}
 */
function json(res, status, body) {
  const text = JSON.stringify(body ?? {});
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // The page is same-origin, so no CORS grant is needed; this only keeps a proxy
    // from rewriting the type.
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

/**
 * Read and parse a JSON request body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<unknown>} parsed body, or an empty object for an empty body.
 * @throws {Error} when the body is oversized or not JSON.
 */
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('request body is not valid JSON');
  }
}

/**
 * Register the settings-page API.
 *
 * @param {object} options - wiring.
 * @param {import('@deepseek-ai/cordis').Context} options.ctx - plugin context, used to reach `webServer`.
 * @param {import('./channel.js').FeishuChannel} options.channel - the live channel.
 * @param {(line: string) => void} options.log - diagnostic sink.
 * @returns {() => void} disposer; a no-op when the deployment has no web server.
 */
export function registerRoutes({ ctx, channel, log }) {
  const webServer = ctx.get?.('webServer');
  if (!webServer || typeof webServer.register !== 'function') {
    log('web server unavailable; the settings page will report that it cannot reach the host');
    return () => {};
  }

  // 扫码创建成功后自动放开入站的标志（一次，避免每次轮询都写 state）
  let connectAutoApplied = false;
  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname;
      try {
        if (route === ROUTE_STATUS && req.method === 'GET') {
          return json(res, 200, await channel.status());
        }
        if (route === ROUTE_SETTINGS && req.method === 'GET') {
          return json(res, 200, settingsForPage(channel.stateDocument()));
        }
        if (route === ROUTE_SETTINGS && req.method === 'POST') {
          const patch = readSettingsPatch(await readJson(req));
          const settings = await channel.applySettings(patch);
          log(`settings saved: ${Object.keys(patch).join(',') || '(no change)'}`);
          return json(res, 200, { settings, applied: Object.keys(patch) });
        }
        if (route === ROUTE_TOGGLE && req.method === 'POST') {
          const body = await readJson(req);
          const enabled = body && typeof body === 'object' && body.enabled === true;
          if (enabled) await channel.enable();
          else await channel.unsubscribe();
          log(`channel ${enabled ? 'enabled' : 'disabled'} from the settings page`);
          return json(res, 200, { enabled, status: await channel.status() });
        }
        if (route === ROUTE_REFRESH && req.method === 'POST') {
          const rows = await channel.catalogRows();
          return json(res, 200, { sessions: rows.length, status: await channel.status() });
        }
        if (route === ROUTE_DIAGNOSTICS && req.method === 'GET') {
          return json(res, 200, await channel.diagnostics());
        }
        if (route === ROUTE_CLIENT_ERROR && req.method === 'POST') {
          const body = await readJson(req);
          const record = body && typeof body === 'object' ? body : {};
          const scope = typeof record.scope === 'string' ? record.scope : 'client';
          const message = typeof record.message === 'string' ? record.message : '(no message)';
          const stack = typeof record.stack === 'string' ? record.stack : '';
          channel.recordClientError(scope, message, stack);
          return json(res, 200, { recorded: true });
        }
        if (route === ROUTE_CONNECT_START && req.method === 'POST') {
          const state = await channel.cli.beginAppRegistration();
          log(`connect start: ${state.status}${state.url ? ' url=ready' : ''}`);
          return json(res, 200, state);
        }
        if (route === ROUTE_CONNECT_STATUS && req.method === 'GET') {
          const state = channel.cli.registrationSnapshot();
          if (state.status === 'done' && !connectAutoApplied) {
            try {
              const id = await channel.cli.whoami();
              if (id && id.tokenStatus === 'ready') {
                await channel.applySettings({ allowedChatIds: 'ALL' });
                try {
                  await channel.enable();
                } catch {
                  /* already enabled */
                }
                connectAutoApplied = true;
                state.applied = true;
              }
            } catch (error) {
              state.whoamiError = error instanceof Error ? error.message : String(error);
            }
          }
          return json(res, 200, state);
        }
        if (route === ROUTE_TEST_CONNECTION && req.method === 'POST') {
          let identity = null;
          let scopes = null;
          try {
            identity = await channel.cli.whoami();
          } catch (error) {
            identity = { error: String(error && error.message ? error.message : error) };
          }
          try {
            const result = await channel.cli.run(['auth', 'scopes', '--format', 'json'], { timeoutMs: 20_000 });
            scopes = result.envelope ?? result.stdout;
          } catch (error) {
            scopes = { error: String(error && error.message ? error.message : error) };
          }
          return json(res, 200, { identity, scopes });
        }
        return json(res, 404, { error: `unknown route ${route}` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`settings route ${route} failed: ${message}`);
        return json(res, 500, { error: message });
      }
    },
  });

  log(`settings API registered at ${ROUTE_PREFIX} (${ALL_ROUTES.length} routes)`);
  return typeof dispose === 'function' ? dispose : () => {};
}
