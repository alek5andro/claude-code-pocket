// Claude Code Pocket — agent
// Runs on your computer. The web page writes commands to Firestore; this agent picks them up,
// runs Claude Code locally (headless, `claude -p`) and streams the answers back.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { Firestore } = require('@google-cloud/firestore');

const DIR = __dirname;
const CONFIG_PATH = path.join(DIR, 'config.json');
const MODES = ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'];
// '' = Claude Code's default model. Any claude-* model id is accepted.
const validModel = (m) => m === '' || /^claude-[a-z0-9.\-]{2,60}$/i.test(String(m || ''));

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('Missing agent/config.json. Copy agent/config.example.json to agent/config.json and fill it in.');
  process.exit(1);
}
const cfg = Object.assign(
  {
    databaseId: '(default)',
    serviceAccount: 'service-account.json',
    cwd: process.cwd(),
    permissionMode: 'default',
    model: '',
    claudePath: '',
    showInVsCode: true,
    uploadsDir: path.join(DIR, '..', 'uploads'),
    lockPort: 47615,
  },
  JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')),
);
if (!cfg.projectId) { console.error('config.json: "projectId" is required.'); process.exit(1); }
const saveConfig = () => fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));

const db = new Firestore({
  projectId: cfg.projectId,
  databaseId: cfg.databaseId,
  keyFilename: path.resolve(DIR, cfg.serviceAccount),
  ignoreUndefinedProperties: true,
});

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const isWin = process.platform === 'win32';

// ---------- Finding the Claude Code binary ----------
function findClaude() {
  if (cfg.claudePath && fs.existsSync(cfg.claudePath)) return cfg.claudePath;
  // The VS Code extension ships its own binary; its folder changes with every update.
  const exe = isWin ? 'claude.exe' : 'claude';
  for (const base of ['.vscode', '.vscode-insiders', '.cursor']) {
    const ext = path.join(os.homedir(), base, 'extensions');
    if (!fs.existsSync(ext)) continue;
    const found = fs.readdirSync(ext)
      .filter((d) => d.startsWith('anthropic.claude-code-'))
      .map((d) => path.join(ext, d, 'resources', 'native-binary', exe))
      .filter((p) => fs.existsSync(p))
      .map((p) => ({ p, t: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (found.length) return found[0].p;
  }
  const local = path.join(os.homedir(), '.local', 'bin', exe);
  if (fs.existsSync(local)) return local;
  return 'claude'; // rely on PATH
}

// ---------- Sessions on disk (~/.claude/projects/<slug>/<id>.jsonl) ----------
function projectDir() {
  const slug = path.resolve(cfg.cwd).replace(/[^a-zA-Z0-9]/g, '-');
  const root = path.join(os.homedir(), '.claude', 'projects');
  const hit = fs.existsSync(root) ? fs.readdirSync(root).find((d) => d.toLowerCase() === slug.toLowerCase()) : null;
  return path.join(root, hit || slug);
}
const sessionFile = (id) => (/^[0-9a-f-]{36}$/i.test(id) ? path.join(projectDir(), id + '.jsonl') : null);

function readSlice(file, fromEnd, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
    return { text: buf.toString('utf8'), partial: len < size };
  } finally {
    fs.closeSync(fd);
  }
}

const TITLES_PATH = path.join(DIR, 'titles.json');
const customTitles = fs.existsSync(TITLES_PATH) ? JSON.parse(fs.readFileSync(TITLES_PATH, 'utf8')) : {};
function sessionTitle(file) {
  if (!fs.existsSync(file)) return '(untitled)';
  const pick = (txt, key, last) => {
    const all = [...txt.matchAll(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`, 'g'))];
    if (!all.length) return null;
    try { return JSON.parse(`"${(last ? all[all.length - 1] : all[0])[1]}"`); } catch { return null; }
  };
  const tail = readSlice(file, true, 400000).text;
  // A title set by hand (/rename) wins. It is remembered in titles.json because it scrolls out of the file tail.
  const sid = path.basename(file, '.jsonl');
  const custom = pick(tail, 'customTitle', true);
  if (custom && customTitles[sid] !== custom) { customTitles[sid] = custom; fs.writeFileSync(TITLES_PATH, JSON.stringify(customTitles, null, 2)); }
  let t = customTitles[sid] || pick(tail, 'aiTitle', true);
  if (!t) {
    const head = readSlice(file, false, 400000).text;
    t = pick(head, 'aiTitle', false) || pick(tail, 'lastPrompt', true) || pick(head, 'lastPrompt', false);
  }
  return (t || '(untitled)').replace(/\s+/g, ' ').trim().slice(0, 120);
}
function listSessions(limit = 30) {
  const dir = projectDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ id: f.slice(0, -6), file: path.join(dir, f), t: Math.round(fs.statSync(path.join(dir, f)).mtimeMs) }))
    .sort((a, b) => b.t - a.t)
    .slice(0, limit);
}

// ---------- Turning a session file into chat items ----------
const cleanUser = (s) => String(s || '')
  .replace(/<(system-reminder|ide_selection|ide_opened_file|command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification)[^>]*>[\s\S]*?<\/\1>/g, '')
  .replace(/<\/?pasted_content[^>]*>/g, '')
  .replace(/\((Attached (photos|documents) from the phone)[^)]*\)/g, '')
  .trim();
function toolLine(b) {
  const i = b.input || {};
  const d = i.description || i.file_path || i.pattern || i.command || i.query || i.skill || i.prompt || '';
  return `${b.name}${d ? ': ' + String(d).replace(/\s+/g, ' ').slice(0, 110) : ''}`;
}
function pushItem(items, r, t) {
  const last = items[items.length - 1];
  if (r === 't' && last && last.r === 't') last.t += '\n' + t; // consecutive tool steps are grouped
  else items.push({ r, t });
}
function entryToItems(o, items) {
  if (!o || o.isSidechain || o.isMeta || o.isCompactSummary || !o.message) return;
  const c = o.message.content;
  if (o.type === 'user') {
    let text = '';
    let imgs = 0;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text') text += (text ? '\n' : '') + b.text;
        if (b.type === 'image') imgs++;
      }
    }
    text = cleanUser(text);
    if (imgs) text += (text ? '\n' : '') + `[${imgs} photo${imgs > 1 ? 's' : ''}]`;
    if (text) pushItem(items, 'u', text);
  } else if (o.type === 'assistant' && Array.isArray(c)) {
    for (const b of c) {
      if (b.type === 'text' && b.text.trim()) pushItem(items, 'a', b.text);
      if (b.type === 'tool_use') pushItem(items, 't', toolLine(b));
    }
  }
}
// Firestore documents hold up to 1 MiB, so long histories are trimmed from the start.
function fitItems(items, maxItems = 80, budget = 600000) {
  const out = items.slice(-maxItems).map((it) => ({ r: it.r, t: it.t.length > 30000 ? it.t.slice(0, 30000) + '\n… (truncated)' : it.t }));
  let size = out.reduce((n, it) => n + Buffer.byteLength(it.t), 0);
  while (size > budget && out.length > 1) size -= Buffer.byteLength(out.shift().t);
  return out;
}
function buildHistory(id) {
  const file = sessionFile(id);
  if (!file || !fs.existsSync(file)) return { items: [], more: false };
  const { text, partial } = readSlice(file, true, 64 * 1024 * 1024);
  const lines = text.split('\n');
  if (partial) lines.shift();
  const items = [];
  for (const line of lines) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    if (line.length > 3000000) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'user' || o.type === 'assistant') entryToItems(o, items);
  }
  const fitted = fitItems(items);
  return { items: fitted, more: partial || fitted.length < items.length };
}

// ---------- Sync with Firestore ----------
const runs = new Map(); // sessionId -> { child, stopped }
const known = new Map(); // sessionId -> synced mtime

async function syncSessions(force) {
  const list = listSessions();
  const batch = db.batch();
  let n = 0;
  for (const s of list) {
    if (!force && known.get(s.id) === s.t) continue;
    known.set(s.id, s.t);
    batch.set(db.doc('sessions/' + s.id), { title: sessionTitle(s.file), updatedAt: s.t, running: runs.has(s.id) }, { merge: true });
    n++;
  }
  if (force) {
    const ids = new Set(list.map((s) => s.id));
    const snap = await db.collection('sessions').get();
    snap.forEach((d) => { if (!ids.has(d.id) && !runs.has(d.id)) { batch.delete(d.ref); n++; } });
  }
  if (n) await batch.commit();
}
const heartbeat = () => db.doc('agent/status').set({
  lastSeen: Date.now(),
  cwd: cfg.cwd,
  mode: cfg.permissionMode,
  running: [...runs.keys()],
  host: os.hostname(),
  model: cfg.model || '',
  usage: cfg.usage || null,
}).catch((e) => log('heartbeat:', e.message));

// Plan limits arrive as a "rate_limit_event" in the stream; saved so the page can show them.
function saveUsage(info) {
  const w = (info && info.unifiedWindows) || {};
  const pct = (x) => (x && typeof x.utilization === 'number' ? Math.round(x.utilization * 100) : null);
  const at = (x) => (x && x.resetsAt ? x.resetsAt * 1000 : null);
  cfg.usage = { five: pct(w.five_hour), fiveReset: at(w.five_hour), week: pct(w.seven_day), weekReset: at(w.seven_day), status: info.status || '', at: Date.now() };
  saveConfig();
}
const childEnv = () => ({ ...process.env, ...(cfg.showInVsCode ? { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' } : {}) });

// Quick limit check with a tiny one-off prompt (not saved as a session); at most once every 5 minutes.
let lastProbe = 0;
function probeUsage() {
  if (Date.now() - lastProbe < 5 * 60000) return heartbeat();
  lastProbe = Date.now();
  return new Promise((res) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
    if (cfg.probeModel) args.push('--model', cfg.probeModel);
    const child = spawn(findClaude(), args, { cwd: os.tmpdir(), windowsHide: true, env: childEnv() });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d.toString('utf8'); });
    child.on('error', () => res());
    child.on('close', () => {
      for (const line of buf.split(/\r?\n/)) {
        try { const m = JSON.parse(line); if (m.type === 'rate_limit_event' && m.rate_limit_info) saveUsage(m.rate_limit_info); } catch {}
      }
      heartbeat().then(res);
    });
    child.stdin.end('Reply with: ok');
  });
}

async function publishHistory(id, cutRunning) {
  const h = buildHistory(id);
  if (cutRunning) {
    // while a run is in progress, the last prompt and its answer come from the "live" document
    let i = h.items.length - 1;
    while (i >= 0 && h.items[i].r !== 'u') i--;
    if (i >= 0) h.items = h.items.slice(0, i);
  }
  await db.doc('history/' + id).set({ items: h.items, more: h.more, at: Date.now() });
}

// ---------- Attachments ----------
const safeId = (x) => /^[A-Za-z0-9]{10,40}$/.test(String(x));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// Photos uploaded by the page (uploads/{id}) are saved to disk and deleted from Firestore.
async function takeImages(ids) {
  const out = [];
  fs.mkdirSync(cfg.uploadsDir, { recursive: true });
  for (const uid of ids.slice(0, 6)) {
    if (!safeId(uid)) continue;
    const ref = db.doc('uploads/' + uid);
    const d = (await ref.get()).data();
    await ref.delete().catch(() => {});
    if (!d || typeof d.data !== 'string') continue;
    const mime = d.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    const file = path.join(cfg.uploadsDir, `${stamp()}-${out.length + 1}.${mime === 'image/png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(file, Buffer.from(d.data, 'base64'));
    out.push({ mime, data: d.data, file });
  }
  return out;
}

// Documents arrive split into chunks (uploadChunks/{id}_{n}) because a Firestore document holds up to 1 MiB.
async function takeFiles(ids) {
  const out = [];
  fs.mkdirSync(cfg.uploadsDir, { recursive: true });
  for (const uid of ids.slice(0, 6)) {
    if (!safeId(uid)) continue;
    const ref = db.doc('uploads/' + uid);
    const d = (await ref.get()).data();
    await ref.delete().catch(() => {});
    if (!d || d.kind !== 'file' || !(d.chunks >= 1 && d.chunks <= 60)) continue;
    const parts = [];
    for (let i = 0; i < d.chunks; i++) {
      const cref = db.doc(`uploadChunks/${uid}_${i}`);
      const c = (await cref.get()).data();
      await cref.delete().catch(() => {});
      if (c && typeof c.data === 'string') parts.push(Buffer.from(c.data, 'base64'));
    }
    if (parts.length !== d.chunks) { log('incomplete document:', d.name); continue; }
    // no path separators and no parentheses (they would break the note given to Claude)
    const name = String(d.name || 'document').replace(/[\\/:*?"<>|()\x00-\x1f]/g, '_').slice(-120) || 'document';
    const file = path.join(cfg.uploadsDir, `${stamp()}-${name}`);
    fs.writeFileSync(file, Buffer.concat(parts));
    out.push({ file, name });
  }
  return out;
}

// ---------- Running Claude Code ----------
async function runClaude(id, text, images = [], files = []) {
  if (runs.has(id)) return;
  const file = sessionFile(id);
  if (!file) return;
  const exists = fs.existsSync(file);
  const docsLine = files.length ? `\n[Documents: ${files.map((f) => f.name).join(', ')}]` : '';
  const docsNote = files.length ? `\n\n(Attached documents from the phone are saved on this computer; read them as needed: ${files.map((f) => f.file).join(', ')})` : '';
  const prompt = (text + docsLine + (images.length ? `\n[${images.length} photo${images.length > 1 ? 's' : ''}]` : '')).trim();
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', cfg.permissionMode];
  if (images.length) args.push('--input-format', 'stream-json');
  if (cfg.model) args.push('--model', cfg.model);
  args.push(exists ? '--resume' : '--session-id', id);

  const liveRef = db.doc('live/' + id);
  const items = [];
  let steps = 0, result = null, stderr = '', buf = '', dirty = false, writing = false;
  const startedAt = Date.now();
  const flush = async () => {
    if (writing) { dirty = true; return; }
    writing = true;
    dirty = false;
    try {
      await liveRef.set({ running: true, prompt, steps, startedAt, items: fitItems(items, 40, 300000) });
    } catch (e) { log('live:', e.message); }
    writing = false;
  };
  const timer = setInterval(() => { if (dirty) flush(); }, 1200);

  const child = spawn(findClaude(), args, { cwd: cfg.cwd, windowsHide: true, env: childEnv(), detached: !isWin });
  const run = { child, stopped: false };
  runs.set(id, run);
  log('start:', id.slice(0, 8), JSON.stringify(prompt.slice(0, 60)));
  await flush();
  await db.doc('sessions/' + id).set({ title: exists ? sessionTitle(file) : prompt.replace(/\s+/g, ' ').slice(0, 60), updatedAt: Date.now(), running: true }, { merge: true });
  heartbeat();

  const onLine = (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'assistant' && m.message && Array.isArray(m.message.content) && !m.parent_tool_use_id) {
      for (const b of m.message.content) {
        if (b.type === 'text' && b.text.trim()) pushItem(items, 'a', b.text);
        if (b.type === 'tool_use') { steps++; pushItem(items, 't', toolLine(b)); }
      }
      dirty = true;
    }
    if (m.type === 'result') result = m;
    if (m.type === 'rate_limit_event' && m.rate_limit_info) { saveUsage(m.rate_limit_info); heartbeat(); }
  };
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-2000); });
  if (images.length) {
    // photos go inline with the message; their paths on disk are given too, so Claude can use them as files
    const note = `${(text + docsLine).trim()}\n\n(Attached photos from the phone are also saved on this computer: ${images.map((i) => i.file).join(', ')})${docsNote}`;
    const content = [{ type: 'text', text: note }, ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }))];
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
  } else child.stdin.write(prompt + docsNote);
  child.stdin.end();

  const code = await new Promise((res) => {
    child.on('close', res);
    child.on('error', (e) => { stderr += String(e); res(-1); });
  });
  clearInterval(timer);
  if (buf.trim()) onLine(buf.trim());
  runs.delete(id);

  let note = '';
  if (run.stopped) note = 'Stopped by you.';
  else if (!result) note = `Claude exited without an answer (code ${code}). ${stderr.slice(-600)}`;
  else {
    if (result.is_error) note = 'Error: ' + String(result.result || result.subtype || '').slice(0, 600);
    const denied = [...new Set((result.permission_denials || []).map((d) => d.tool_name))];
    if (denied.length) note += `${note ? ' ' : ''}Blocked by permissions (${cfg.permissionMode}): ${denied.join(', ')}.`;
  }
  log('done:', id.slice(0, 8), note || 'ok');

  try {
    if (fs.existsSync(file)) await publishHistory(id, false);
    const limit = !!(result && result.is_error && /limit/i.test(String(result.result || '')));
    await liveRef.set({ running: false, note, limit, at: Date.now() });
    known.delete(id);
    await syncSessions(false);
    await db.doc('sessions/' + id).set({ running: false }, { merge: true });
  } catch (e) { log('finish:', e.message); }
  heartbeat();
}

function stopRun(id) {
  const run = runs.get(id);
  if (!run) return;
  run.stopped = true;
  if (isWin) execFile('taskkill', ['/pid', String(run.child.pid), '/T', '/F'], () => {});
  else { try { process.kill(-run.child.pid, 'SIGTERM'); } catch { run.child.kill('SIGTERM'); } }
}

// ---------- Commands from the page ----------
async function handle(doc) {
  const c = doc.data();
  await doc.ref.delete().catch(() => {});
  const id = String(c.sessionId || '');
  const stale = Date.now() - (c.createdAt || 0) > 10 * 60 * 1000;
  if (stale && c.type !== 'open') { log('old command skipped:', c.type); return; }
  if (c.type === 'open' && sessionFile(id)) return publishHistory(id, runs.has(id));
  if (c.type === 'send' && sessionFile(id) && !runs.has(id)) {
    const text = typeof c.text === 'string' ? c.text.trim().slice(0, 100000) : '';
    const images = Array.isArray(c.images) && c.images.length ? await takeImages(c.images) : [];
    const files = Array.isArray(c.files) && c.files.length ? await takeFiles(c.files) : [];
    if (!text && !images.length && !files.length) return;
    return runClaude(id, text, images, files);
  }
  if (c.type === 'stop') return stopRun(id);
  if (c.type === 'mode' && MODES.includes(c.mode)) { cfg.permissionMode = c.mode; saveConfig(); return heartbeat(); }
  if (c.type === 'model' && validModel(c.model)) { cfg.model = c.model; saveConfig(); log('model:', c.model || 'default'); return heartbeat(); }
  if (c.type === 'usage') return probeUsage();
  if (c.type === 'refresh') return syncSessions(true);
}

async function main() {
  log('Folder:', cfg.cwd);
  log('Claude:', findClaude());
  // after a restart no run is alive any more
  const stuck = await db.collection('live').where('running', '==', true).get();
  for (const d of stuck.docs) await d.ref.set({ running: false, note: 'The agent restarted during this run.', at: Date.now() });
  await syncSessions(true);
  await heartbeat();
  setInterval(heartbeat, 30000);
  setInterval(() => syncSessions(false).catch((e) => log('sync:', e.message)), 20000);

  db.collection('commands').onSnapshot((snap) => {
    for (const ch of snap.docChanges()) {
      if (ch.type === 'added') handle(ch.doc).catch((e) => log('command:', e.message));
    }
  }, (e) => { log('connection lost:', e.message); process.exit(1); }); // the start script restarts it
  log('Ready.', cfg.webUrl ? 'Open ' + cfg.webUrl : '');
}

// Only one agent at a time: a local port acts as the lock.
const lock = net.createServer();
lock.once('error', () => { console.log('Another agent is already running. Exiting.'); process.exit(77); });
lock.listen(cfg.lockPort, '127.0.0.1', () => main().catch((e) => { console.error(e); process.exit(1); }));
