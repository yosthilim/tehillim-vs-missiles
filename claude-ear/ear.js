'use strict';
// ear.js - "the ear": listens to a Slack channel and wakes Claude Code when a new message arrives.
//
// How it works:
//   1. Slack pushes every message to this computer over Socket Mode (a WebSocket, no public URL, free).
//   2. Messages that arrive close together are merged: we wait for a short silence (quietMs) before waking.
//   3. Safety net: every catchupMs we also ask conversations.history for anything we missed.
//   4. Waking = running `claude -p` in this folder (so it reads CLAUDE.md) with the new messages.
//      CLAUDE_CODE_OAUTH_TOKEN is removed from the child environment, because with it
//      Claude Code runs WITHOUT the claude.ai connectors - and the Slack connector is how Claude replies.
//   5. Brakes: max wakes per hour, quiet hours, one wake at a time, state saved on disk.
//
// Requirements: Node.js 22+ (built-in fetch and WebSocket). No npm packages.
// Usage:  node ear.js             run the ear (normally started by Task Scheduler / launchd)
//         node ear.js check       verify tokens, Socket Mode and channel membership
//         node ear.js status      print the last status snapshot
//         node ear.js dry-wake    print the prompt Claude would receive (no Claude call)

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DIR = __dirname;
const DEFAULTS = {
  api: 'https://slack.com/api',
  quietMs: 6000,            // wait for 6s of silence before waking (merges bursts)
  maxHoldMs: 45000,         // ...but never hold a message longer than 45s
  catchupMs: 120000,        // safety-net poll of conversations.history every 2 minutes
  maxWakesPerHour: 30,      // brake against two assistants answering each other forever
  wakeTimeoutMs: 10 * 60000,// kill a Claude run that takes longer than 10 minutes
  claudeCommand: 'claude',
  allowedTools: [
    'ToolSearch',
    'mcp__claude_ai_Slack__slack_send_message',
    'mcp__claude_ai_Slack__slack_read_thread',
    'mcp__claude_ai_Slack__slack_read_channel',
  ],
  timeZone: 'UTC',
  quietHours: [],           // e.g. [{ "days": [0,1,2,3,4,5,6], "from": "23:00", "to": "07:00" }]
  ignoreUsers: [],          // YOUR Slack member ID - Claude's replies are posted as you
};

function loadConfig(dir) {
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) throw new Error('config.json not found - copy config.example.json to config.json and fill it in');
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

// Is `date` inside one of the quiet-hour windows (in the configured time zone)?
function inQuietHours(date, windows, timeZone) {
  if (!windows || !windows.length) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  const toMin = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
  return windows.some((w) => {
    const days = w.days || [0, 1, 2, 3, 4, 5, 6];
    const from = toMin(w.from), to = toMin(w.to);
    if (from <= to) return days.includes(day) && mins >= from && mins < to;
    // window crosses midnight: the evening part belongs to `day`, the morning part to the day before
    return (days.includes(day) && mins >= from) || (days.includes((day + 6) % 7) && mins < to);
  });
}

function createEar(opts = {}) {
  const conf = { ...DEFAULTS, ...(opts.config || loadConfig(opts.dir || DIR)) };
  const dir = opts.dir || DIR;
  const now = opts.now || (() => Date.now());
  const doFetch = opts.fetch || globalThis.fetch;
  const WS = opts.WebSocket || globalThis.WebSocket;
  const wake = opts.wake || defaultWake;
  const channels = new Set(conf.channels || []);
  const ignore = new Set(conf.ignoreUsers || []);
  const F = (n) => path.join(dir, n);
  const STATE = F('ear.state.json'), LOG = F('ear.log'), STATUS = F('ear.status.json');

  let S = { last: {}, seen: [], pending: [], wakes: [], threads: {} };
  try { S = { ...S, ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch { /* first run */ }
  const R = { ws: null, wsState: 'down', me: null, lastNewAt: 0, firstPendingAt: 0, lastCatchupAt: 0,
    needCatchup: null, nextConnectAt: 0, backoff: 0, waking: false, lastErr: null, startedAt: now() };

  function log(line) {
    try {
      if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1024 * 1024) fs.renameSync(LOG, LOG + '.1');
      fs.appendFileSync(LOG, `[${new Date(now()).toISOString()}] ${line}\n`, 'utf8');
    } catch { /* logging must never stop the ear */ }
  }
  function save() {
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S), 'utf8');
    fs.renameSync(tmp, STATE);
  }

  async function api(method, params, token, get) {
    const auth = { Authorization: 'Bearer ' + (token || conf.botToken) };
    const url = `${conf.api}/${method}` + (get ? '?' + new URLSearchParams(params) : '');
    const res = await doFetch(url, get ? { headers: auth } : {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(params || {}),
    });
    const j = await res.json();
    if (!j.ok) throw new Error(`${method}: ${j.error || res.status}`);
    return j;
  }

  // Take one message (from a push event or from catch-up). Returns true if it is new and queued.
  function take(m, channel) {
    if (!m || !m.ts || !channels.has(channel)) return false;
    if (m.subtype && !['bot_message', 'file_share', 'thread_broadcast'].includes(m.subtype)) return false; // joins, edits, deletes
    const key = channel + ':' + m.ts;
    if (S.seen.includes(key)) return false;
    S.seen.push(key);
    if (S.seen.length > 1000) S.seen = S.seen.slice(-800);
    if (!S.last[channel] || Number(m.ts) > Number(S.last[channel])) S.last[channel] = m.ts;
    if (m.thread_ts || m.reply_count) noteThread(channel, m);
    const fromMe = (R.me && (m.user === R.me.user_id || (m.bot_id && m.bot_id === R.me.bot_id))) || ignore.has(m.user);
    if (fromMe) { save(); return false; }
    S.pending.push({
      channel, ts: m.ts, thread_ts: m.thread_ts || '', from: m.username || (m.bot_profile && m.bot_profile.name) || m.user || m.bot_id || '?',
      text: String(m.text || '').slice(0, 6000), files: (m.files || []).map((f) => f.name || f.title || 'file').slice(0, 10),
    });
    R.lastNewAt = now();
    if (!R.firstPendingAt) R.firstPendingAt = now();
    save();
    log(`new message in ${channel} ts ${m.ts} from ${m.user || m.bot_id}`);
    return true;
  }

  function noteThread(channel, m) {
    const k = channel + ':' + (m.thread_ts || m.ts);
    const cur = S.threads[k] || { last: m.thread_ts || m.ts, at: 0 };
    if (Number(m.ts) > Number(cur.last)) cur.last = m.ts;
    cur.at = now();
    S.threads[k] = cur;
    const keys = Object.keys(S.threads);
    if (keys.length > 40) keys.sort((a, b) => S.threads[a].at - S.threads[b].at).slice(0, keys.length - 40).forEach((x) => delete S.threads[x]);
  }

  async function catchup(why) {
    R.lastCatchupAt = now();
    for (const ch of channels) {
      if (!S.last[ch]) { // first run: remember where we are, do not flood Claude with old history
        const j = await api('conversations.history', { channel: ch, limit: '20' }, null, true);
        S.last[ch] = (j.messages && j.messages[0] && j.messages[0].ts) || '0';
        for (const m of j.messages || []) S.seen.push(ch + ':' + m.ts);
        save();
        continue;
      }
      const j = await api('conversations.history', { channel: ch, oldest: S.last[ch], limit: '50' }, null, true);
      let n = 0;
      for (const m of (j.messages || []).slice().reverse()) if (take(m, ch)) n++;
      if (n) log(`catch-up (${why}): ${n} message(s) that were not pushed`);
    }
    for (const k of Object.keys(S.threads)) { // replies inside active threads are not in conversations.history
      const i = k.indexOf(':'), ch = k.slice(0, i), tts = k.slice(i + 1);
      if (!channels.has(ch) || now() - S.threads[k].at > 48 * 3600e3) { delete S.threads[k]; continue; }
      const t = await api('conversations.replies', { channel: ch, ts: tts, oldest: S.threads[k].last, limit: '50' }, null, true);
      for (const x of t.messages || []) if (x.ts !== tts) take(x, ch);
    }
    save();
  }

  async function connect() {
    if (now() < R.nextConnectAt) return;
    try {
      if (!R.me) R.me = await api('auth.test', {});
      const o = await api('apps.connections.open', {}, conf.appToken);
      const ws = new WS(o.url);
      R.ws = ws; R.wsState = 'connecting'; R.connectAt = now();
      ws.onmessage = (ev) => { try { onFrame(ws, JSON.parse(String(ev.data))); } catch (e) { log('bad frame: ' + e.message); } };
      ws.onclose = () => { if (R.ws === ws) { R.ws = null; R.wsState = 'down'; } };
      ws.onerror = (e) => { R.lastErr = 'websocket: ' + ((e && e.message) || 'error'); };
      R.backoff = 0;
    } catch (e) {
      R.lastErr = e.message;
      R.backoff = Math.min((R.backoff || 2000) * 2, 60000);
      R.nextConnectAt = now() + R.backoff;
      log(`connect failed: ${e.message} (retry in ${Math.round(R.backoff / 1000)}s)`);
    }
  }

  function onFrame(ws, f) {
    if (f.envelope_id) { try { ws.send(JSON.stringify({ envelope_id: f.envelope_id })); } catch { /* catch-up covers it */ } }
    if (f.type === 'hello') { R.wsState = 'up'; R.lastErr = null; R.needCatchup = 'connected'; log('connected to Slack (push active)'); return; }
    if (f.type === 'disconnect') { log('Slack asked to reconnect'); try { ws.close(); } catch { /* closed */ } R.ws = null; R.wsState = 'down'; return; }
    if (f.type !== 'events_api') return;
    const ev = f.payload && f.payload.event;
    if (ev && ev.type === 'message' && ev.subtype !== 'message_replied') take(ev, ev.channel);
  }

  function buildPrompt(batch) {
    const lines = batch.map((p) => [
      '--- message ---',
      `channel_id: ${p.channel}`,
      `ts: ${p.ts}`,
      `reply_in_thread_ts: ${p.thread_ts || p.ts}`,
      `from: ${p.from}`,
      p.files.length ? `files: ${p.files.join(', ')}` : null,
      'text:',
      p.text,
    ].filter((x) => x !== null).join('\n')).join('\n\n');
    return `New Slack message(s) arrived in the shared channel. Follow CLAUDE.md in this folder.\n\n${lines}\n\n` +
      'Reply (if a reply is needed) with mcp__claude_ai_Slack__slack_send_message, in the thread given in reply_in_thread_ts of the LAST message.';
  }

  async function deliver() {
    const batch = S.pending.slice();
    if (!batch.length || R.waking) return;
    S.wakes = (S.wakes || []).filter((t) => now() - t < 3600e3);
    if (S.wakes.length >= conf.maxWakesPerHour) {
      if (!R.brakeLogged) { log(`BRAKE: ${conf.maxWakesPerHour} wakes in the last hour - holding ${batch.length} message(s) until the hour passes`); R.brakeLogged = true; }
      return; // nothing is lost: messages stay pending
    }
    R.brakeLogged = false;
    S.pending = []; R.firstPendingAt = 0;
    S.wakes.push(now()); save();
    R.waking = true;
    log(`waking Claude with ${batch.length} message(s) (${S.wakes.length} wake(s) this hour)`);
    try {
      const r = await wake(buildPrompt(batch), { conf, dir, log });
      log(`Claude finished (exit ${r && r.code})`);
    } catch (e) {
      log('wake failed: ' + e.message + ' - messages returned to the queue');
      S.pending = batch.concat(S.pending); save();
    } finally { R.waking = false; }
  }

  async function step() {
    const quiet = inQuietHours(new Date(now()), conf.quietHours, conf.timeZone);
    R.quiet = quiet;
    if (!conf.appToken || !conf.botToken) { R.lastErr = 'missing appToken / botToken in config.json'; return writeStatus(); }
    if (!R.ws) await connect();
    if (R.ws && R.wsState === 'connecting' && now() - R.connectAt > 30000) { try { R.ws.close(); } catch { /* closed */ } R.ws = null; R.wsState = 'down'; }
    if (R.wsState === 'up' && (R.needCatchup || now() - R.lastCatchupAt > conf.catchupMs)) {
      const why = R.needCatchup || 'safety-net'; R.needCatchup = null;
      try { await catchup(why); } catch (e) { R.lastErr = e.message; log('catch-up failed: ' + e.message); }
    }
    // quiet hours: keep listening and saving, but do not wake Claude until they end
    if (!quiet && S.pending.length && (now() - R.lastNewAt >= conf.quietMs || now() - R.firstPendingAt >= conf.maxHoldMs)) deliver();
    writeStatus();
  }

  let lastStatus = 0;
  function writeStatus(force) {
    if (!force && now() - lastStatus < 15000) return;
    lastStatus = now();
    try { fs.writeFileSync(STATUS, JSON.stringify(status(), null, 1), 'utf8'); } catch { /* not critical */ }
  }
  function status() {
    return { at: new Date(now()).toISOString(), pid: process.pid, push: R.wsState, quietHours: !!R.quiet, waking: R.waking,
      pending: S.pending.length, wakesLastHour: (S.wakes || []).filter((t) => now() - t < 3600e3).length,
      channels: [...channels], bot: R.me ? R.me.user : null, lastError: R.lastErr };
  }

  return { step, take, deliver, catchup, onFrame, connect, buildPrompt, api, status, state: () => S, runtime: R, conf, log };
}

// Default wake: run `claude -p` in the ear folder, prompt on stdin, without CLAUDE_CODE_OAUTH_TOKEN.
function defaultWake(prompt, { conf, dir, log }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // with this variable the claude.ai connectors (Slack) are NOT loaded
    const args = ['-p', '--allowedTools', conf.allowedTools.join(',')];
    if (conf.model) args.push('--model', conf.model);
    // Windows: `claude` may be a .cmd shim, so it runs through the shell as one quoted command line.
    const child = process.platform === 'win32'
      ? spawn(`${conf.claudeCommand} ${args.map((a) => `"${a}"`).join(' ')}`, { cwd: dir, env, shell: true, windowsHide: true })
      : spawn(conf.claudeCommand, args, { cwd: dir, env, windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { log('Claude run timed out - stopping it'); child.kill(); }, conf.wakeTimeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      log('Claude said: ' + out.trim().slice(0, 1500).replace(/\s+/g, ' '));
      resolve({ code });
    });
    child.stdin.end(prompt);
  });
}

// Single instance: a lock file with our PID. A stale lock (dead PID) is taken over.
function acquireLock(dir) {
  const lock = path.join(dir, 'ear.lock');
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (pid && pid !== process.pid) { try { process.kill(pid, 0); return false; } catch { /* dead - take over */ } }
  } catch { /* no lock */ }
  fs.writeFileSync(lock, String(process.pid));
  return true;
}

async function main() {
  const cmd = process.argv[2] || 'run';
  if (cmd === 'status') {
    try { console.log(fs.readFileSync(path.join(DIR, 'ear.status.json'), 'utf8')); } catch { console.log('No status yet - is the ear running?'); }
    return;
  }
  const ear = createEar();
  if (cmd === 'check') {
    const me = await ear.api('auth.test', {});
    console.log(`bot token OK: ${me.user} in workspace ${me.team}`);
    const o = await ear.api('apps.connections.open', {}, ear.conf.appToken);
    console.log('app token / Socket Mode: ' + (o.url ? 'OK' : 'no URL'));
    for (const ch of ear.conf.channels || []) {
      try {
        const i = await ear.api('conversations.info', { channel: ch }, null, true);
        console.log(`channel #${i.channel.name}: ${i.channel.is_member ? 'bot is a member' : 'bot is NOT a member - type /invite in the channel'}`);
      } catch (e) { console.log(`channel ${ch}: ${e.message}`); }
    }
    return;
  }
  if (cmd === 'dry-wake') {
    console.log(ear.buildPrompt([{ channel: (ear.conf.channels || ['C000'])[0], ts: '1700000000.000100', thread_ts: '', from: 'Instinct', text: 'Hello Claude, this is a test.', files: [] }]));
    return;
  }
  if (!acquireLock(DIR)) return; // another ear is already running
  ear.log(`ear started (pid ${process.pid})`);
  process.on('unhandledRejection', (e) => ear.log('unhandledRejection: ' + String((e && e.stack) || e).slice(0, 400)));
  for (;;) {
    try { await ear.step(); } catch (e) { ear.log('step: ' + String(e.stack || e).slice(0, 400)); }
    await new Promise((r) => setTimeout(r, 500));
  }
}

module.exports = { createEar, inQuietHours, defaultWake, DEFAULTS };

if (require.main === module) main().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
