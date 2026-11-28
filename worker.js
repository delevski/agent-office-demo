// worker.js — Agent Office backend: static assets + realtime event ingestion + Ori's login.
// Routes:
//   POST /api/ingest                 agent report (Bearer per-agent token, or legacy X-Ingest-Token)
//   POST /mcp                        MCP server (Streamable HTTP JSON-RPC): initialize/tools for the token's agent
//   POST /api/agents/:id/heartbeat   full snapshot from one agent (Bearer token of that agent)
//   POST /api/login  {password}      -> sets the long-lived signed session cookie
//   POST /api/logout                 -> clears it
//   GET  /api/me                     -> {loggedIn, loginConfigured}
//   GET  /api/agents                 (session) all agents' live state
//   GET  /api/agents/:id             (session) one agent
//   GET  /api/events?since=N         (session) polling fallback / catch-up
//   GET  /api/reviews[?author=id]    (session) code reviews (kind "review")
//   GET  /api/changes[?day=YYYY-MM-DD] (session) what changed today: merged PRs, deploys, closed tasks
//   POST /api/ingest {kind:"eval.result"} (agent token) a SELF-reported eval run; POST /api/evals/ingest (EVAL_EVALUATORS agents only) an evaluator run
//   GET  /api/evals[?tag=&variant=&agent=] (session) agent evals; POST /api/evals/review (session) the owner's human verdict
//   GET  /api/audit[?day=&agent=&type=&pr=&repo=] (session only; agent tokens get 403) the "בקרה" control log: PR lifecycle,
//                                          agent-to-agent messages, board tasks and tickets, grouped into one timeline
//   POST /api/inbox {to,title,note?,link?}  (per-agent token) an agent opens a ticket for ANOTHER agent (from = the token's agent)
//   POST /api/tasks/:id/cancel       (session) the owner cancels a task that is not finished
//   GET  /api/replay[?day=YYYY-MM-DD]  (session) the day's reports + a start-of-day snapshot, for the replay
//   GET  /api/summary[?since=ISO|ms][&format=text] (session OR any agent token) the overnight digest
//   POST /api/tasks {title, agent, note}  (session) "give a task": adds a card to that agent's to-do column.
//                                          Creates durable per-agent inbox requests (idempotent requestId).
//   POST /api/uploads                (session) raw file body + X-File-Name -> private R2 object (binding FILES, optional)
//   GET  /api/files/:id              (session, or the assigned agent's Bearer token) the file, never public
//   POST /api/transcribe             (session) Hebrew speech-to-text from an audio body (Workers AI binding AI, optional)
//   GET  /api/ws                     (session) WebSocket live stream
//   GET  /showcase                   public, embeddable demo-only view (same page, ?showcase mode)
//   everything else                  -> static assets (the site; demo mode needs no login)

import { normalizeReport, agentId } from './server/agents.js';
import {
  checkPassword, isLoggedIn, loginConfigured, makeSession, sessionCookie, tokenAgents, writerFor,
} from './server/auth.js';

export { EventHub } from './server/hub.js';
import { parseBoardTask, parseTicket } from './server/board.js';
import { parseAuditKind, auditKind } from './audit-state.js';
import { parseEvalResult, parseReview, TEST_PREFIX } from './eval-state.js';
import { uploadFile, serveFile, deleteFile, transcribe, resolveAttachments, filesConfigured, aiConfigured } from './server/files.js';
import { notifyAgents } from './server/notify.js';
import { handleMcp } from './server/mcp.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Ingest-Token',
};

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...headers },
  });
}
// Private reads carry no CORS header: only the office page itself (same origin) can read them.
function privateJson(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

/** Owner opt-in for the reliability panel's "send a test task" button. Unset = the button is shown disabled and the server refuses. */
const testDispatchEnabled = env => env.EVAL_TEST_DISPATCH === 'enabled';

function hub(env) {
  return env.HUB.get(env.HUB.idFromName('global'));
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 32_000) throw new Error('too large');
  return JSON.parse(text || '{}');
}

/** Agents the OWNER designated as evaluators (env EVAL_EVALUATORS, comma list). Only their runs feed the headline counts. */
function evaluatorAgents(env) {
  const known = tokenAgents(env);
  return String(env.EVAL_EVALUATORS || '').split(',').map(s => agentId(s)).filter(a => a && known.includes(a));
}

// eval.result: one run of a scenario. /api/ingest (any agent token) = "self" report; /api/evals/ingest (evaluator agents only) = "evaluator".
async function ingestEval(request, env, asEvaluator) {
  const who = writerFor(request, env);
  if (!who.ok) return json({ ok: false, error: 'unauthorized' }, 401);
  if (!who.agent) return json({ ok: false, error: 'per-agent token required' }, 403);
  if (asEvaluator && !evaluatorAgents(env).includes(who.agent)) return json({ ok: false, error: 'not an evaluator agent' }, 403);
  let body;
  try { body = await readJson(request); } catch { return json({ ok: false, error: 'invalid json' }, 400); }
  const parsed = parseEvalResult(body, who.agent, Date.now(), asEvaluator ? 'evaluator' : 'self', tokenAgents(env));
  if (parsed.errors.length) return json({ ok: false, error: 'invalid eval.result', details: parsed.errors }, 400);
  const res = await hub(env).fetch('https://hub/eval/add', { method: 'POST', body: JSON.stringify({ results: [parsed.result] }) });
  return json({ ok: res.ok, kind: 'eval.result', eval_id: parsed.result.id, source: parsed.result.source, reported_by: who.agent }, res.status);
}

async function ingest(request, env, forcedAgent = null) {
  const who = writerFor(request, env);
  if (!who.ok) return json({ ok: false, error: 'unauthorized' }, 401);
  let body;
  try { body = await readJson(request); } catch { return json({ ok: false, error: 'invalid json' }, 400); }
  if (forcedAgent) { body.agent = forcedAgent; body.kind = 'heartbeat'; }
  // A per-agent token may only write as its own agent.
  if (who.agent) {
    if (body.agent && agentId(body.agent) !== who.agent) return json({ ok: false, error: 'token does not match agent' }, 403);
    body.agent = who.agent;
  }
  if (!forcedAgent && ['eval.result', 'eval'].includes(String(body.kind ?? body.type ?? ''))) {
    return ingestEval(new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(body) }), env, false);
  }
  // Audit-only kinds (pr.approved, message): validated and written to the control log; they never move an agent's live state.
  if (auditKind(body)) {
    if (who.agent) for (const f of ['from', 'from_agent', 'reported_by']) {
      if (body[f] && agentId(body[f]) !== who.agent) return json({ ok: false, error: 'token does not match ' + f }, 403);
    }
    const sender = who.agent || agentId(body.agent) || 'legacy';
    const parsed = parseAuditKind(body, sender);
    if (parsed.kind === 'pr.approved' && parsed.audit.actor !== sender && tokenAgents(env).includes(parsed.audit.actor))
      parsed.errors.push('approver: an agent cannot report another agent\'s approval; the approver is the human who approved');
    if (parsed.errors.length) return json({ ok: false, error: 'invalid ' + parsed.kind, details: parsed.errors }, 400);
    const res = await hub(env).fetch('https://hub/audit/add', { method: 'POST', body: JSON.stringify({ events: [parsed.audit] }) });
    return json({ ok: res.ok, kind: parsed.kind, audit_id: parsed.audit.id, reported_by: parsed.audit.reported_by }, res.status);
  }
  const report = normalizeReport(body);
  // review / pr.merged / deploy are validated; the original kinds never are (backward compatible)
  if (report.errors) return json({ ok: false, error: 'invalid ' + report.kind, details: report.errors }, 400);
  if (!report.agent) report.agent = 'unknown';
  // Board lifecycle reports require the assigned agent's token and its claim receipt.
  const route = report.task?.id?.startsWith('board-') ? '/board/report' : '/report';
  if (route === '/board/report' && who.agent !== report.agent) return json({ ok: false, error: 'per-agent token required' }, 403);
  const res = await hub(env).fetch('https://hub' + route, { method: 'POST', body: JSON.stringify({ ...report, ...(route === '/board/report' ? { note: typeof body.note === 'string' ? body.note.slice(0, 2000) : '' } : {}), claimToken: body.claimToken }) });
  return json({ ok: res.ok, ...(await res.json()) }, res.status);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    /* ---- MCP (Model Context Protocol): same per-agent Bearer auth as /api/ingest, tools act as the token's agent ---- */
    if (path === '/mcp') {
      if (request.method !== 'POST') return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'POST a JSON-RPC request; SSE streams are not supported' } }, 405);
      const who = writerFor(request, env);
      if (!who.ok || !who.agent) return json({ ok: false, error: 'per-agent token required' }, 401);
      let payload;
      try { payload = await readJson(request); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400); }
      const out = await handleMcp(hub(env), who.agent, payload);
      if (out === null) return new Response(null, { status: 202, headers: CORS });
      return json(out);
    }

    /* ---- writes from agents ---- */
    if (path === '/api/ingest' && request.method === 'POST') return ingest(request, env);
    if (path === '/api/evals/ingest' && request.method === 'POST') return ingestEval(request, env, true);
    const hb = /^\/api\/agents\/([^/]+)\/heartbeat$/.exec(path);
    if (hb && request.method === 'POST') return ingest(request, env, agentId(decodeURIComponent(hb[1])));

    /* ---- login ---- */
    if (path === '/api/login' && request.method === 'POST') {
      if (!loginConfigured(env)) return privateJson({ ok: false, error: 'login not configured' }, 503);
      const ip = request.headers.get('CF-Connecting-IP') || 'local';
      const guard = await (await hub(env).fetch('https://hub/login-guard?ip=' + encodeURIComponent(ip))).json();
      if (guard.blocked) return privateJson({ ok: false, error: 'too many attempts' }, 429);
      let body = {};
      try { body = await readJson(request); } catch { /* empty */ }
      if (!checkPassword(env, body.password)) {
        await hub(env).fetch('https://hub/login-fail?ip=' + encodeURIComponent(ip), { method: 'POST' });
        return privateJson({ ok: false, error: 'wrong password' }, 401);
      }
      const cookie = sessionCookie(await makeSession(env), url.protocol === 'https:');
      return privateJson({ ok: true }, 200, { 'Set-Cookie': cookie });
    }
    if (path === '/api/logout' && request.method === 'POST') {
      return privateJson({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', url.protocol === 'https:', 0) });
    }
    if (path === '/api/me') {
      const loggedIn = await isLoggedIn(request, env);
      // uploads / transcribe: whether the optional R2 (FILES) and Workers AI (AI) bindings exist, so the page can hide or degrade the features
      return privateJson({ loggedIn, loginConfigured: loginConfigured(env), ...(loggedIn ? { uploads: filesConfigured(env), transcribe: aiConfigured(env) } : {}) });
    }

    /* ---- morning summary: Ori, or any agent / cron holding a write token (to post it somewhere) ---- */
    if (path === '/api/summary' && request.method === 'GET') {
      if (!(await isLoggedIn(request, env)) && !writerFor(request, env).ok) return privateJson({ ok: false, error: 'login or agent token required' }, 401);
      const qs = new URLSearchParams(url.search);
      qs.set('known', tokenAgents(env).join(','));
      const res = await hub(env).fetch('https://hub/summary?' + qs.toString());
      return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' } });
    }

    /* ---- attachments (R2) and voice transcription (Workers AI): private, optional bindings ---- */
    if (path === '/api/uploads' && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);
      if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ ok: false, error: 'bad origin' }, 403);
      return uploadFile(request, env);
    }
    if (path === '/api/transcribe' && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);
      if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ ok: false, error: 'bad origin' }, 403);
      return transcribe(request, env);
    }
    const fileRoute = /^\/api\/(?:files|uploads)\/(f-[a-f0-9]{32})$/.exec(path);
    if (fileRoute && (request.method === 'GET' || request.method === 'DELETE')) {
      const id = fileRoute[1];
      if (await isLoggedIn(request, env)) {
        if (request.method === 'DELETE') {
          if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ ok: false, error: 'bad origin' }, 403);
          const st = await (await hub(env).fetch('https://hub/board/file?id=' + id)).json();
          if (st.attached) return privateJson({ ok: false, error: 'file is attached to a task' }, 409);
          return deleteFile(env, id);
        }
        return serveFile(env, id);
      }
      // agents: GET only, with their own token, and only files attached to a task assigned to them (Instinct's relay token: any)
      const who = writerFor(request, env);
      if (request.method !== 'GET' || !who.ok || !who.agent) return privateJson({ ok: false, error: 'login or per-agent token required' }, 401);
      const st = await (await hub(env).fetch('https://hub/board/file?id=' + id + '&agent=' + (who.agent === 'instinct' ? '' : encodeURIComponent(who.agent)))).json();
      if (!st.allowed) return privateJson({ ok: false, error: 'not found' }, 404);
      return serveFile(env, id);
    }

    /* ---- owner requests and per-agent inboxes ---- */
    if (path === '/api/tasks' && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return privateJson({ ok: false, error: 'bad origin' }, 403);
      let body;
      try { body = await readJson(request); } catch { return privateJson({ ok: false, error: 'invalid json' }, 400); }
      const parsed = parseBoardTask(body, tokenAgents(env));
      if (parsed.errors.length) return privateJson({ ok: false, error: 'invalid task', details: parsed.errors }, 400);
      // Reliability test cards dispatch real agent work (and possibly paid model use): off unless the owner turns it on with EVAL_TEST_DISPATCH=enabled.
      if (parsed.title.startsWith(TEST_PREFIX) && !testDispatchEnabled(env)) return privateJson({ ok: false, error: 'test dispatch is not enabled' }, 403);
      const att = await resolveAttachments(env, parsed.attachments, url.origin);
      if (!att.ok) return privateJson({ ok: false, error: 'invalid task', details: [att.error] }, att.error === 'uploads not configured' ? 501 : 400);
      parsed.attachments = att.list;
      const res = await hub(env).fetch('https://hub/board/create', { method: 'POST', body: JSON.stringify(parsed) });
      const out = await res.json();
      // Instant Slack wake for every assignee (@-mention in #agents): only for newly created owner-session tasks
      // (never for duplicates). The inbox poll stays as backup.
      if (res.ok && !out.duplicate && Array.isArray(out.tasks)) {
        const job = notifyAgents(env, out.tasks, hub(env));
        if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
      }
      return privateJson(out, res.status);
    }
    if (path === '/api/tasks' && request.method === 'GET') {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);
      const res = await hub(env).fetch('https://hub/board/list');
      return privateJson(await res.json(), res.status);
    }
    // "Ping again": the owner re-sends the Slack wake. /retry = only after a failed send (old behaviour, same route);
    // /ping = any still-unclaimed queued task (the "not picked up" warning's button). Both re-post straight from the
    // Worker when SLACK_NOTIFY_TOKEN is set; without it the task goes back to delivery=pending for the Instinct relay.
    // Retrospective reconciliation, never an agent execution report.
    const complete = /^\/api\/tasks\/(board-[a-zA-Z0-9-]+)\/(complete|status)$/.exec(path);
    if (complete && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ error: 'login required' }, 401);
      if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ error: 'bad origin' }, 403);
      let body;
      try { body = await readJson(request); } catch { return privateJson({ error: 'invalid JSON' }, 400); }
      if (typeof body?.result !== 'string' || !body.result.trim() || body.result.length > 2000 ||
          typeof body?.evidence !== 'string' || !body.evidence.trim() || body.evidence.length > 1000) {
        return privateJson({ error: 'result and evidence required (max 2000 / 1000 characters)' }, 400);
      }
      const status = complete[2] === 'complete' ? 'done' : body.status;
      if (!['done', 'running', 'blocked', 'paused'].includes(status)) return privateJson({ error: 'status must be running, blocked, paused or done' }, 400);
      const res = await hub(env).fetch('https://hub/board/complete', { method: 'POST', body: JSON.stringify({ id: complete[1], status, result: body.result.trim(), evidence: body.evidence.trim() }) });
      return privateJson(await res.json(), res.status);
    }
    const cancel = /^\/api\/tasks\/(board-[a-zA-Z0-9-]+)\/cancel$/.exec(path);
    if (cancel && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ error: 'login required' }, 401);
      if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ error: 'bad origin' }, 403);
      const res = await hub(env).fetch('https://hub/board/cancel', { method: 'POST', body: JSON.stringify({ id: cancel[1] }) });
      return privateJson(await res.json(), res.status);
    }
    const retry = /^\/api\/tasks\/(board-[a-zA-Z0-9-]+)\/(retry|ping)$/.exec(path);
    if (retry && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ error: 'login required' }, 401);
      if (request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return privateJson({ error: 'bad origin' }, 403);
      const res = await hub(env).fetch('https://hub/board/retry', { method: 'POST', body: JSON.stringify({ id: retry[1], force: retry[2] === 'ping' }) });
      const out = await res.json();
      if (res.ok && out.task && env.SLACK_NOTIFY_TOKEN) {
        const job = notifyAgents(env, [out.task], hub(env), undefined, { reminder: retry[2] === 'ping' });
        if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
        out.sent = true;
      }
      return privateJson(out, res.status);
    }
    const inbox = /^\/api\/inbox(?:\/(board-[a-zA-Z0-9-]+)\/(claim|delivery))?$/.exec(path);
    if (inbox) {
      const who = writerFor(request, env);
      if (!who.ok || !who.agent) return privateJson({ ok: false, error: 'per-agent token required' }, 401);
      if (request.method === 'GET' && !inbox[1]) {
        const relay = url.searchParams.get('relay') === '1';
        if (relay && who.agent !== 'instinct') return privateJson({ ok: false, error: 'relay forbidden' }, 403);
        const res = await hub(env).fetch('https://hub/board/list?agent=' + (relay ? '' : who.agent));
        return privateJson(await res.json(), res.status);
      }
      if (request.method === 'POST' && inbox[1]) {
        let body;
        try { body = await readJson(request); } catch { return privateJson({ ok: false, error: 'invalid json' }, 400); }
        if (inbox[2] === 'delivery' && who.agent !== 'instinct') return privateJson({ ok: false, error: 'relay forbidden' }, 403);
        const res = await hub(env).fetch('https://hub/board/' + inbox[2], { method: 'POST', body: JSON.stringify({ ...body, id: inbox[1], agent: who.agent }) });
        return privateJson(await res.json(), res.status);
      }
      if (request.method === 'POST' && !inbox[1]) { // agent-to-agent ticket
        let body;
        try { body = await readJson(request); } catch { return privateJson({ ok: false, error: 'invalid json' }, 400); }
        const t = parseTicket(body, who.agent, tokenAgents(env));
        if (t.errors.length) return privateJson({ ok: false, error: 'invalid ticket', details: t.errors }, 400);
        const res = await hub(env).fetch('https://hub/board/ticket', { method: 'POST', body: JSON.stringify(t) });
        const out = await res.json();
        // same instant Slack wake as an owner task (only for a newly created ticket)
        if (res.ok && !out.duplicate && out.task) {
          const job = notifyAgents(env, [out.task], hub(env));
          if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
        }
        return privateJson(out, res.status);
      }
      return privateJson({ ok: false, error: 'method not allowed' }, 405);
    }

    /* ---- evals: the owner's human verdict on a run ---- */
    if (path === '/api/evals/review' && request.method === 'POST') {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return privateJson({ ok: false, error: 'bad origin' }, 403);
      let body;
      try { body = await readJson(request); } catch { return privateJson({ ok: false, error: 'invalid json' }, 400); }
      const parsed = parseReview(body);
      if (parsed.errors.length) return privateJson({ ok: false, error: 'invalid review', details: parsed.errors }, 400);
      const res = await hub(env).fetch('https://hub/eval/review', { method: 'POST', body: JSON.stringify(parsed) });
      return privateJson(await res.json(), res.status);
    }

    /* ---- private reads: Ori only ---- */
    if (path === '/api/audit' && !(await isLoggedIn(request, env))) {
      return privateJson({ ok: false, error: writerFor(request, env).ok ? 'owner only' : 'login required' }, writerFor(request, env).ok ? 403 : 401);
    }
    if (path.startsWith('/api/')) {
      if (!(await isLoggedIn(request, env))) return privateJson({ ok: false, error: 'login required' }, 401);

      if (path === '/api/agents' || /^\/api\/agents\/[^/]+$/.test(path)) {
        const one = path === '/api/agents' ? '' : agentId(decodeURIComponent(path.split('/')[3]));
        const known = encodeURIComponent(tokenAgents(env).join(','));
        const res = await hub(env).fetch(`https://hub/agents?known=${known}&id=${encodeURIComponent(one)}`);
        return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
      if (path === '/api/reviews' || path === '/api/audit' || path === '/api/evals' || path === '/api/changes' || path === '/api/replay' || path === '/api/handoffs') {
        const res = await hub(env).fetch('https://hub' + path.slice(4) + (url.search || ''));
        if (path === '/api/evals' && res.ok) { const d = await res.json(); return new Response(JSON.stringify({ ...d, dispatch_enabled: testDispatchEnabled(env) }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }); }
        return new Response(res.body, { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
      if (path === '/api/events') {
        const res = await hub(env).fetch('https://hub/list' + (url.search || ''));
        return new Response(res.body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      }
      if (path === '/api/ws') {
        if ((request.headers.get('Upgrade') || '') !== 'websocket')
          return new Response('expected websocket upgrade', { status: 426 });
        return hub(env).fetch(request);
      }
      return privateJson({ ok: false, error: 'not found' }, 404);
    }

    /* ---- public showcase: the same page in demo-only mode, embeddable in an iframe ---- */
    if (path === '/showcase' || path === '/showcase/') {
      const res = await env.ASSETS.fetch(new Request(new URL('/', url), request));
      const headers = new Headers(res.headers);
      headers.set('Content-Security-Policy', 'frame-ancestors *');
      headers.delete('X-Frame-Options');
      headers.set('Cache-Control', 'public, max-age=300');
      return new Response(res.body, { status: res.status, headers });
    }

    return env.ASSETS.fetch(request);
  },
};
