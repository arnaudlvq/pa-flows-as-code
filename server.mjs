// MCP server "pa-flows-as-code": plan and apply Power Automate flow definitions kept in a git repo.
// Neither tool takes a definition: both read <flows dir>/<flow>.json from disk, so what
// reaches Power Automate is the file itself. Calls go through the FlowAgent MCP
// server of the power-automate plugin (preview_update, update_flow, get_flow).
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// PA_FLOWS_DIR: folder holding <flow>.json and <flow>.meta.json (default: ./flows of the project).
// PA_FLOWS_DEFAULT: flow used when a call names none (default: none, the flow is required).
const FLOWS_DIR = resolve(process.env.PA_FLOWS_DIR || join(process.cwd(), 'flows'));
const DEFAULT_FLOW = process.env.PA_FLOWS_DEFAULT || null;
const FLOW_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const CALL_TIMEOUT_MS = 120000;
const MAX_DIFF_CHARS = 20000;

const log = (...a) => process.stderr.write(`[pa-flows-as-code] ${a.join(' ')}\n`);

// ---------- FlowAgent child (MCP client over stdio) ----------

function findFlowAgent() {
  if (process.env.FLOWAGENT_MCP) return process.env.FLOWAGENT_MCP;
  const base = join(homedir(), '.claude', 'plugins', 'cache', 'power-platform-skills', 'power-automate');
  const versions = existsSync(base) ? readdirSync(base) : [];
  const num = v => v.split('.').map(n => parseInt(n, 10) || 0);
  versions.sort((a, b) => {
    const x = num(a), y = num(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  });
  for (const v of versions) {
    const p = join(base, v, 'server', 'mcp.mjs');
    if (existsSync(p)) return p;
  }
  throw new Error(`FlowAgent not found under ${base}. Is the power-automate plugin installed?`);
}

let agent = null;

function startAgent() {
  const mjs = findFlowAgent();
  const root = dirname(dirname(mjs));
  const child = spawn(process.execPath, [mjs], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { child, buf: '', pending: new Map(), nextId: 0, ready: null };
  child.stdout.on('data', d => {
    state.buf += d;
    let i;
    while ((i = state.buf.indexOf('\n')) >= 0) {
      const line = state.buf.slice(0, i);
      state.buf = state.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && state.pending.has(m.id)) {
        state.pending.get(m.id)(m);
        state.pending.delete(m.id);
      }
    }
  });
  child.stderr.on('data', () => {});
  child.on('exit', () => {
    for (const r of state.pending.values()) r({ error: { message: 'FlowAgent exited' } });
    state.pending.clear();
    if (agent === state) agent = null;
  });
  state.rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++state.nextId;
    const t = setTimeout(() => { state.pending.delete(id); reject(new Error(`FlowAgent ${method} timed out`)); }, CALL_TIMEOUT_MS);
    state.pending.set(id, m => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  state.ready = (async () => {
    const init = await state.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pa-flows-as-code', version: '1.0.0' } });
    if (init.error) throw new Error(`FlowAgent initialize failed: ${init.error.message}`);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    log('FlowAgent', init.result?.serverInfo?.version ?? '?', 'from', mjs);
  })();
  return state;
}

// Calls a FlowAgent tool and returns its parsed JSON result; throws on tool errors.
async function callAgent(name, args) {
  if (!agent) agent = startAgent();
  await agent.ready;
  const m = await agent.rpc('tools/call', { name, arguments: args });
  if (m.error) throw new Error(`${name}: ${m.error.message}`);
  const text = (m.result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (m.result?.isError || (data && typeof data === 'object' && data.code === 'tool-error')) {
    throw new Error(`${name}: ${typeof data === 'object' ? data.message ?? text : text}`);
  }
  return data;
}

// ---------- helpers ----------

const canonical = v => JSON.stringify(sortKeys(v), null, 2) + '\n';
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])]));
  return v;
}

// flows/<flow>.json and flows/<flow>.meta.json; the name never leaves the flows folder.
function flowName(args) {
  const name = args?.flow ?? DEFAULT_FLOW;
  if (name === null) throw new Error('No flow given and PA_FLOWS_DEFAULT is not set.');
  if (typeof name !== 'string' || !FLOW_NAME_RE.test(name)) throw new Error(`Invalid flow name: ${JSON.stringify(name)}`);
  const defPath = join(FLOWS_DIR, `${name}.json`);
  const metaPath = join(FLOWS_DIR, `${name}.meta.json`);
  if (!existsSync(defPath) || !existsSync(metaPath)) throw new Error(`flows/${name}.json or flows/${name}.meta.json not found.`);
  return { name, defPath, metaPath };
}

function readRepo({ defPath, metaPath }) {
  const raw = readFileSync(defPath, 'utf8');
  const definition = JSON.parse(raw);
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  if (!meta.flowId) throw new Error(`${metaPath}: flowId missing`);
  return { raw, definition, meta, sha: createHash('sha256').update(raw).digest('hex') };
}

function lineDiff(liveDef, repoDef) {
  const dir = mkdtempSync(join(tmpdir(), 'flows-plan-'));
  const a = join(dir, 'live.json'), b = join(dir, 'repo.json');
  writeFileSync(a, canonical(liveDef));
  writeFileSync(b, canonical(repoDef));
  try {
    execFileSync('git', ['diff', '--no-index', '--no-color', '-U3', '--', a, b], { encoding: 'utf8' });
    return '';
  } catch (e) {
    if (e.status === 1) return String(e.stdout).split('\n').slice(4).join('\n');
    throw e;
  }
}

const envArgs = meta => (meta.environment ? { env: meta.environment } : {});
// Connection references come from the meta file, sent with both preview_update and
// update_flow so the preview token covers them. A flow gains a connector only through
// a reviewed change to its meta file.
const refArgs = meta => (meta.connectionReferences ? { connectionRefs: meta.connectionReferences } : {});

// ---------- tools ----------

let lastPlan = null;

async function plan(args) {
  const f = flowName(args);
  const FLOW_NAME = f.name;
  const { definition, meta, sha } = readRepo(f);
  const live = await callAgent('get_flow', { ...envArgs(meta), flow: meta.flowId });
  const p = live.properties ?? {};
  const diffText = lineDiff(p.definition ?? {}, definition);
  const preview = await callAgent('preview_update', { ...envArgs(meta), flow: meta.flowId, definition, ...refArgs(meta) });
  const hasChanges = Boolean(preview?.diff?.hasChanges);

  lastPlan = { flow: FLOW_NAME, sha, token: preview.token, hasChanges, expiresAt: preview.expiresAt };

  const out = [];
  out.push(`Flow: ${p.displayName} (${meta.flowId}), state ${p.state}`);
  out.push(`Repo file: flows/${FLOW_NAME}.json, sha256 ${sha.slice(0, 12)}`);
  if (meta.lastModifiedTime && p.lastModifiedTime !== meta.lastModifiedTime) {
    out.push(`DRIFT: the live flow was modified at ${p.lastModifiedTime}; the repo last matched it at ${meta.lastModifiedTime}. The diff below shows what apply would overwrite.`);
  }
  out.push(`FlowAgent summary: ${preview?.diff?.summary ?? '?'}`);
  if (Boolean(diffText) !== hasChanges) {
    out.push(`WARNING: line diff and FlowAgent disagree (line diff ${diffText ? 'has' : 'has no'} changes, FlowAgent hasChanges=${hasChanges}).`);
  }
  if (!hasChanges && !diffText) {
    out.push('No changes: the live flow already matches the repo file. apply would do nothing.');
  } else {
    out.push(`Plan valid until ${preview.expiresAt}. Run apply to send this exact file.`);
    out.push('', '--- live', '+++ repo', diffText.length > MAX_DIFF_CHARS ? diffText.slice(0, MAX_DIFF_CHARS) + '\n... (diff truncated)' : diffText);
  }
  return out.join('\n');
}

async function apply(args) {
  const f = flowName(args);
  const FLOW_NAME = f.name;
  if (!lastPlan) throw new Error('No plan in this session. Run plan first.');
  if (lastPlan.flow !== FLOW_NAME) throw new Error(`The last plan was for ${lastPlan.flow}, not ${FLOW_NAME}. Run plan for ${FLOW_NAME} first.`);
  const { definition, meta, sha } = readRepo(f);
  if (sha !== lastPlan.sha) {
    lastPlan = null;
    throw new Error('The repo file changed since the plan. Run plan again.');
  }
  const planned = lastPlan;
  lastPlan = null; // a plan is used once
  if (!planned.hasChanges) return 'Nothing to apply: the live flow already matches the repo file.';
  if (Date.parse(planned.expiresAt) < Date.now()) throw new Error('The plan expired. Run plan again.');

  const result = await callAgent('update_flow', {
    ...envArgs(meta),
    flow: meta.flowId,
    definition,
    ...refArgs(meta),
    previewToken: planned.token,
    autoResolveConnectionRefs: false,
  });

  const live = await callAgent('get_flow', { ...envArgs(meta), flow: meta.flowId });
  const p = live.properties ?? {};
  const matches = canonical(p.definition ?? {}) === canonical(definition);
  meta.lastModifiedTime = p.lastModifiedTime;
  meta.state = p.state;
  writeFileSync(f.metaPath, JSON.stringify(meta, null, 2) + '\n');

  const out = [`Applied flows/${FLOW_NAME}.json (sha256 ${sha.slice(0, 12)}) to ${p.displayName}.`];
  out.push(matches ? 'Verified: the live definition now matches the repo file.' : 'WARNING: the live definition read back does not match the repo file. Run plan to see the difference.');
  out.push(`lastModifiedTime ${p.lastModifiedTime} written to flows/${FLOW_NAME}.meta.json.`);
  const backup = result?.backup ?? result?.backupFile ?? result?.snapshot;
  if (backup) out.push(`FlowAgent backup: ${typeof backup === 'string' ? backup : JSON.stringify(backup)}`);
  return out.join('\n');
}

const FLOW_INPUT = {
  type: 'object',
  properties: {
    flow: {
      type: 'string',
      pattern: FLOW_NAME_RE.source,
      description: `Flow name: reads flows/<flow>.json and flows/<flow>.meta.json.${DEFAULT_FLOW ? ` Default ${DEFAULT_FLOW}.` : ' Required.'}`,
    },
  },
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'plan',
    description: 'Compare flows/<flow>.json with the live Power Automate flow: line diff, drift since the last apply, and a single-use preview token kept by this server. Read-only. The only input is the flow name: the definition is always read from the repo file.',
    inputSchema: FLOW_INPUT,
    run: plan,
  },
  {
    name: 'apply',
    description: 'Send flows/<flow>.json to the live flow, using the token of the last plan for that same flow. Refuses if there is no plan, if the plan was for another flow, if the file changed since the plan, or if the live flow changed since the plan. The only input is the flow name. Reads the flow back, checks it matches the file, and records lastModifiedTime in the meta file.',
    inputSchema: FLOW_INPUT,
    run: apply,
  },
];

// ---------- MCP server over stdio ----------

const send = m => process.stdout.write(JSON.stringify(m) + '\n');

async function handle(m) {
  if (m.id === undefined) return; // notifications
  switch (m.method) {
    case 'initialize':
      return send({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'pa-flows-as-code', version: '1.0.0' },
      } });
    case 'ping':
      return send({ jsonrpc: '2.0', id: m.id, result: {} });
    case 'tools/list':
      return send({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === m.params?.name);
      if (!tool) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool ${m.params?.name}` } });
      try {
        const text = await tool.run(m.params?.arguments ?? {});
        return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(e.message ?? e) }], isError: true } });
      }
    }
    default:
      return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
}

let inBuf = '';
process.stdin.on('data', d => {
  inBuf += d;
  let i;
  while ((i = inBuf.indexOf('\n')) >= 0) {
    const line = inBuf.slice(0, i);
    inBuf = inBuf.slice(i + 1);
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    handle(m).catch(e => log('error', e.message));
  }
});
process.stdin.on('end', () => { agent?.child.kill(); process.exit(0); });
