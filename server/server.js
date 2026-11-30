'use strict';
// Hikari Board API — anonymous classroom Q&A.
// Node 22+ only, no dependencies (node:http + node:sqlite).
// Env: PORT, HOST, DATA_DIR, HIKARI_CLASS_CODE (students), HIKARI_TEACHER_KEY (teacher tools).
// Every request carries X-Class-Code and X-Device (a random id kept in the browser).
// Only a hash of the device id is stored; it is never sent back to anyone.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { summarizeTasks } = require('./task-summary');
const { summarizePosts } = require('./post-summary');

const PORT = Number(process.env.PORT) || 8097;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CLASS_CODE = (process.env.HIKARI_CLASS_CODE || '').trim();
const TEACHER_KEY = (process.env.HIKARI_TEACHER_KEY || '').trim();
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const SUMMARY_PROVIDER = GROQ_API_KEY ? 'groq' : OPENAI_API_KEY ? 'openai' : null;
const SUMMARY_API_KEY = GROQ_API_KEY || OPENAI_API_KEY;
if (!CLASS_CODE || !TEACHER_KEY) {
  console.error('Set HIKARI_CLASS_CODE and HIKARI_TEACHER_KEY.');
  process.exit(1);
}

const SUBJECTS = new Set(['ai-lit', 'web', 'plan1', 'prod', 'design', 'data', 'iot', 'server', 'ai-intro', 'robot']);
const KINDS = new Set(['lost', 'question', 'opinion']);
const STATUSES = new Set(['open', 'explained', 'solved']);
const LIMITS = { posts: 3000, replies: 20000, tasks: 1000 };

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'hikari.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, subject TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', owner TEXT NOT NULL,
  created_at INTEGER NOT NULL, status_at INTEGER);
CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  parent TEXT, role TEXT NOT NULL, text TEXT NOT NULL, owner TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS replies_post ON replies(post_id);
CREATE TABLE IF NOT EXISTS bulbs (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, owner TEXT NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY (post_id, owner));
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, subject TEXT NOT NULL, title TEXT NOT NULL, due TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL, created_at INTEGER NOT NULL);
`);
// v2: each post belongs to a class date (subject → date → posts)
if (!db.prepare('PRAGMA table_info(posts)').all().some((c) => c.name === 'lesson_date')) {
  db.exec('ALTER TABLE posts ADD COLUMN lesson_date TEXT');
}
// The class is in Japan, so "today" means today in Tokyo.
const tokyoDate = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);

// v3: live class feed (Home tab). One row per comment or pinned teacher post, keyed by session.
db.exec(`
CREATE TABLE IF NOT EXISTS live_msgs (
  id TEXT PRIMARY KEY, session TEXT NOT NULL, date TEXT NOT NULL, role TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, owner TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS live_date ON live_msgs(date);
`);
// v4: live comments can reply to another comment, be edited by their author, and get reactions.
{
  const cols = db.prepare('PRAGMA table_info(live_msgs)').all().map((c) => c.name);
  if (!cols.includes('parent')) db.exec('ALTER TABLE live_msgs ADD COLUMN parent TEXT');
  if (!cols.includes('edited_at')) db.exec('ALTER TABLE live_msgs ADD COLUMN edited_at INTEGER');
}
db.exec(`
CREATE TABLE IF NOT EXISTS live_reacts (
  msg_id TEXT NOT NULL REFERENCES live_msgs(id) ON DELETE CASCADE, owner TEXT NOT NULL, kind TEXT NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY (msg_id, owner, kind));
`);
const REACTIONS = new Set(['like', 'idea', 'q', 'clap']);

// ---- timetable ----
// A session = consecutive periods with the same subject on one date; id = `${date}_${subject}_${firstPeriod}`.
const TT = JSON.parse(fs.readFileSync(process.env.TIMETABLE || path.join(__dirname, 'timetable.json'), 'utf8'));
delete TT.note;
for (const p of TT.periods) if (!/^\d{2}:\d{2}$/.test(p.start) || !/^\d{2}:\d{2}$/.test(p.end)) throw new Error('timetable: bad period time');
for (const list of [...Object.values(TT.weekly), ...Object.values(TT.overrides || {})]) {
  for (const s of list) if (s && !SUBJECTS.has(s)) throw new Error('timetable: unknown subject ' + s);
}
TT.overrides = TT.overrides || {};
TT.holidays = TT.holidays || [];
const periodOf = (n) => TT.periods.find((p) => p.p === n);
const tokyoMs = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+09:00`);
function subjectsOn(date) {
  if (TT.overrides[date]) return TT.overrides[date];
  if (TT.holidays.includes(date)) return [];
  return TT.weekly[String(new Date(date + 'T00:00:00Z').getUTCDay())] || [];
}
function sessionsOn(date) {
  const subs = subjectsOn(date);
  const out = [];
  subs.forEach((s, i) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last && subs[i - 1] === s) { last.periods.push(i + 1); return; }
    out.push({ id: `${date}_${s}_${i + 1}`, date, subject: s, periods: [i + 1] });
  });
  return out;
}

const q = {
  posts: db.prepare(`SELECT p.id, p.subject, p.kind, p.text, p.status, p.owner, p.created_at, p.lesson_date,
      (SELECT COUNT(*) FROM bulbs b WHERE b.post_id = p.id) AS bulbs,
      EXISTS (SELECT 1 FROM bulbs b WHERE b.post_id = p.id AND b.owner = ?) AS my_bulb
    FROM posts p ORDER BY p.created_at DESC LIMIT 1000`),
  replies: db.prepare('SELECT id, post_id, parent, role, text, created_at FROM replies ORDER BY created_at LIMIT 5000'),
  tasks: db.prepare('SELECT id, subject, title, due, note, owner, created_at FROM tasks ORDER BY due LIMIT 500'),
  summaryTasks: db.prepare("SELECT id, subject, title, due, note FROM tasks WHERE due >= ? AND (? = 'all' OR subject = ?) ORDER BY due, created_at LIMIT ?"),
  post: db.prepare('SELECT id, owner, status FROM posts WHERE id = ?'),
  reply: db.prepare('SELECT id, post_id FROM replies WHERE id = ?'),
  task: db.prepare('SELECT id, owner FROM tasks WHERE id = ?'),
  count: (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`),
  insPost: db.prepare('INSERT INTO posts (id, subject, kind, text, status, owner, created_at, lesson_date) VALUES (?, ?, ?, ?, \'open\', ?, ?, ?)'),
  setStatus: db.prepare('UPDATE posts SET status = ?, status_at = ? WHERE id = ?'),
  delPost: db.prepare('DELETE FROM posts WHERE id = ?'),
  hasBulb: db.prepare('SELECT 1 FROM bulbs WHERE post_id = ? AND owner = ?'),
  addBulb: db.prepare('INSERT INTO bulbs (post_id, owner, created_at) VALUES (?, ?, ?)'),
  delBulb: db.prepare('DELETE FROM bulbs WHERE post_id = ? AND owner = ?'),
  insReply: db.prepare('INSERT INTO replies (id, post_id, parent, role, text, owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  insTask: db.prepare('INSERT INTO tasks (id, subject, title, due, note, owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  delTask: db.prepare('DELETE FROM tasks WHERE id = ?'),
  live: db.prepare('SELECT id, session, role, pinned, text, owner, created_at, parent, edited_at FROM live_msgs WHERE date >= ? ORDER BY created_at LIMIT 5000'),
  liveMsg: db.prepare('SELECT id, owner, session, date, pinned FROM live_msgs WHERE id = ?'),
  insLive: db.prepare('INSERT INTO live_msgs (id, session, date, role, pinned, text, owner, created_at, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  editLive: db.prepare('UPDATE live_msgs SET text = ?, edited_at = ? WHERE id = ?'),
  delLive: db.prepare('DELETE FROM live_msgs WHERE id = ?'),
  liveReacts: db.prepare(`SELECT r.msg_id, r.kind, COUNT(*) AS n, MAX(r.owner = ?) AS mine
    FROM live_reacts r JOIN live_msgs m ON m.id = r.msg_id WHERE m.date >= ? GROUP BY r.msg_id, r.kind`),
  hasReact: db.prepare('SELECT 1 FROM live_reacts WHERE msg_id = ? AND owner = ? AND kind = ?'),
  addReact: db.prepare('INSERT INTO live_reacts (msg_id, owner, kind, created_at) VALUES (?, ?, ?, ?)'),
  delReact: db.prepare('DELETE FROM live_reacts WHERE msg_id = ? AND owner = ? AND kind = ?'),
};
const counters = { posts: q.count('posts'), replies: q.count('replies'), tasks: q.count('tasks'), live: q.count('live_msgs') };
LIMITS.live = 50000;
const summaryCache = new Map();

// ---- change notification (long-poll) ----
let rev = Date.now();
let waiters = [];
function bump() {
  rev = Math.max(rev + 1, Date.now());
  const w = waiters; waiters = [];
  for (const fn of w) fn();
}

// ---- helpers ----
const newId = () => crypto.randomBytes(9).toString('base64url');
const hash = (s) => crypto.createHash('sha256').update('hikari:' + s).digest('hex');
function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
function cleanText(v, max, label) {
  if (typeof v !== 'string') throw bad(`${label}がありません。`);
  const t = v.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!t) throw bad(`${label}を入力してください。`);
  if (t.length > max) throw bad(`${label}は${max}文字以内にしてください。`);
  return t;
}
function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2020 && y <= 2100;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16 * 1024) { reject(new HttpError(413, '文字数が多すぎます。')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(bad('送信データが正しくありません。')); }
    });
    req.on('error', reject);
  });
}

// ---- rate limits (in memory) ----
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, n: 0 }; buckets.set(key, b); }
  b.n += 1;
  return b.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now - b.start > 15 * 60 * 1000) buckets.delete(k);
}, 5 * 60 * 1000).unref();

// ---- state ----
function state(me) {
  const posts = q.posts.all(me).map((p) => ({
    id: p.id, subject: p.subject, kind: p.kind, text: p.text, status: p.status,
    createdAt: p.created_at, lessonDate: p.lesson_date || tokyoDate(p.created_at),
    bulbs: p.bulbs, myBulb: !!p.my_bulb, mine: p.owner === me,
  }));
  const replies = q.replies.all().map((r) => ({
    id: r.id, postId: r.post_id, parent: r.parent, role: r.role, text: r.text, createdAt: r.created_at,
  }));
  const tasks = q.tasks.all().map((t) => ({
    id: t.id, subject: t.subject, title: t.title, due: t.due, note: t.note, createdAt: t.created_at, mine: t.owner === me,
  }));
  const since = tokyoDate(Date.now() - 14 * 864e5);
  const reacts = {};
  for (const r of q.liveReacts.all(me, since)) {
    const x = reacts[r.msg_id] || (reacts[r.msg_id] = { counts: {}, mine: [] });
    x.counts[r.kind] = r.n;
    if (r.mine) x.mine.push(r.kind);
  }
  const live = q.live.all(since).map((m) => ({
    id: m.id, session: m.session, role: m.role, pinned: !!m.pinned, text: m.text, createdAt: m.created_at, mine: m.owner === me,
    parent: m.parent || null, editedAt: m.edited_at || null,
    reactions: reacts[m.id] ? reacts[m.id].counts : {}, myReactions: reacts[m.id] ? reacts[m.id].mine : [],
  }));
  return { rev, serverNow: Date.now(), timetable: TT, posts, replies, tasks, live };
}

// ---- routes ----
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/^\/hikari/, '');
  if (!p.startsWith('/api/')) throw new HttpError(404, '見つかりません。');
  const route = p.slice(5);
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');

  if (route === 'health') return send(res, 200, { ok: true });

  // class code
  if (!same(req.headers['x-class-code'] || '', CLASS_CODE)) {
    if (limited('fail:' + ip, 20, 10 * 60 * 1000)) throw new HttpError(429, 'コードの入力ミスが多すぎます。10分後にもう一度試してください。');
    throw new HttpError(401, 'クラスコードが違います。');
  }
  const device = String(req.headers['x-device'] || '');
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(device)) throw bad('端末IDがありません。ページを再読み込みしてください。');
  const me = hash(device);
  const tk = req.headers['x-teacher-key'];
  const teacher = !!tk && same(tk, TEACHER_KEY);
  if (tk && !teacher && limited('fail:' + ip, 20, 10 * 60 * 1000)) throw new HttpError(429, 'キーの入力ミスが多すぎます。10分後にもう一度試してください。');

  if (req.method === 'GET' && route === 'hello') return send(res, 200, { ok: true, teacher, aiProvider: SUMMARY_PROVIDER, teacherKeyWrong: !!tk && !teacher });

  if (req.method === 'GET' && route === 'state') {
    const after = Number(url.searchParams.get('after'));
    if (!Number.isFinite(after) || after < rev) return send(res, 200, { teacher, ...state(me) });
    // long-poll: hold up to 25 s for a change
    let done = false;
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer);
      waiters = waiters.filter((f) => f !== finish);
      if (res.writableEnded || res.destroyed) return;
      if (rev > after) send(res, 200, { teacher, ...state(me) });
      else send(res, 200, { rev, unchanged: true });
    };
    const timer = setTimeout(finish, 25000);
    waiters.push(finish);
    res.on('close', () => { if (!done) { done = true; clearTimeout(timer); waiters = waiters.filter((f) => f !== finish); } });
    return;
  }

  if (req.method === 'POST' && route === 'tasks/summary') {
    if (!SUMMARY_PROVIDER) throw new HttpError(503, 'AI要約はまだ設定されていません。');
    const b = await readBody(req);
    const subject = b.subject === 'all' ? 'all' : String(b.subject || '');
    if (subject !== 'all' && !SUBJECTS.has(subject)) throw bad('科目を選んでください。');
    const today = tokyoDate(Date.now());
    const limit = SUMMARY_PROVIDER === 'groq' ? 20 : 60;
    const available = q.summaryTasks.all(today, subject, subject, limit + 1);
    const tasks = available.slice(0, limit);
    if (tasks.length < 2) return send(res, 200, { groups: [], tasks, truncated: available.length > limit, limit });
    const cacheKey = crypto.createHash('sha256').update(JSON.stringify({ subject, tasks })).digest('hex');
    let entry = summaryCache.get(cacheKey);
    if (!entry || Date.now() - entry.at > 10 * 60 * 1000) {
      if (limited('summary:' + me, 4, 60 * 60 * 1000) || limited('summary:all', 30, 60 * 60 * 1000)) {
        throw new HttpError(429, 'AI要約の利用が多いため、しばらく待ってから試してください。');
      }
      entry = { at: Date.now(), promise: summarizeTasks(tasks, SUMMARY_PROVIDER, SUMMARY_API_KEY) };
      summaryCache.set(cacheKey, entry);
      if (summaryCache.size > 20) summaryCache.delete(summaryCache.keys().next().value);
    }
    let groups;
    try { groups = await entry.promise; }
    catch (e) {
      summaryCache.delete(cacheKey);
      console.error('Task summary failed:', e.message);
      throw new HttpError(502, 'AI要約を作れませんでした。少し待ってから再試行してください。');
    }
    return send(res, 200, { groups, tasks, truncated: available.length > limit, limit });
  }

  if (req.method === 'POST' && route === 'posts/summary') {
    if (!SUMMARY_PROVIDER) throw new HttpError(503, 'AI要約はまだ設定されていません。');
    const b = await readBody(req);
    const subject = b.subject === 'all' ? 'all' : String(b.subject || '');
    const date = b.date === 'all' ? 'all' : String(b.date || '');
    const filter = String(b.filter || '');
    const sort = String(b.sort || '');
    if (subject !== 'all' && !SUBJECTS.has(subject)) throw bad('科目を選んでください。');
    if (date !== 'all' && !validDate(date)) throw bad('授業日を選んでください。');
    if (!['open', 'all'].includes(filter) || !['bulbs', 'new'].includes(sort)) throw bad('表示条件が正しくありません。');
    const visible = q.posts.all(me).filter((p) =>
      (subject === 'all' || p.subject === subject) &&
      (date === 'all' || (p.lesson_date || tokyoDate(p.created_at)) === date) &&
      (filter === 'all' || p.status === 'open'));
    visible.sort(sort === 'bulbs' ? (a, b) => b.bulbs - a.bulbs || b.created_at - a.created_at : (a, b) => b.created_at - a.created_at);
    const limit = SUMMARY_PROVIDER === 'groq' ? 12 : 30;
    const maxText = SUMMARY_PROVIDER === 'groq' ? 500 : 1200;
    const posts = visible.slice(0, limit).map((p) => ({
      id: p.id, subject: p.subject, kind: p.kind, text: p.text, status: p.status,
      lessonDate: p.lesson_date || tokyoDate(p.created_at), bulbs: p.bulbs,
    }));
    const excerpts = posts.map((p) => ({ ...p, text: p.text.slice(0, maxText) }));
    const excerpted = posts.some((p) => p.text.length > maxText);
    const base = { posts, limit, truncated: visible.length > limit, excerpted };
    if (!posts.length) return send(res, 200, { ...base, overview: '', themes: [] });
    const cacheKey = 'post:' + crypto.createHash('sha256').update(JSON.stringify({ subject, date, filter, sort, excerpts })).digest('hex');
    let entry = summaryCache.get(cacheKey);
    if (!entry || Date.now() - entry.at > 10 * 60 * 1000) {
      if (limited('summary:' + me, 4, 60 * 60 * 1000) || limited('summary:all', 30, 60 * 60 * 1000)) {
        throw new HttpError(429, 'AI要約の利用が多いため、しばらく待ってから試してください。');
      }
      entry = { at: Date.now(), promise: summarizePosts(excerpts, SUMMARY_PROVIDER, SUMMARY_API_KEY) };
      summaryCache.set(cacheKey, entry);
      if (summaryCache.size > 20) summaryCache.delete(summaryCache.keys().next().value);
    }
    let summary;
    try { summary = await entry.promise; }
    catch (e) {
      summaryCache.delete(cacheKey);
      console.error('Post summary failed:', e.message);
      throw new HttpError(502, 'AI要約を作れませんでした。少し待ってから再試行してください。');
    }
    return send(res, 200, { ...base, ...summary });
  }

  // everything below writes
  if (limited('w:' + me, 40, 60 * 1000) || limited('wip:' + ip, 300, 60 * 1000)) {
    throw new HttpError(429, '操作が多すぎます。1分ほど待ってからもう一度試してください。');
  }
  const now = Date.now();
  let m;

  if (req.method === 'POST' && route === 'posts') {
    const b = await readBody(req);
    if (!SUBJECTS.has(b.subject)) throw bad('科目を選んでください。');
    if (!KINDS.has(b.kind)) throw bad('投稿の種類を選んでください。');
    const text = cleanText(b.text, 1200, '投稿');
    let lessonDate = tokyoDate(now);
    if (b.lessonDate !== undefined && b.lessonDate !== null && b.lessonDate !== '') {
      if (!validDate(b.lessonDate)) throw bad('授業日を選んでください。');
      if (b.lessonDate > tokyoDate(now + 7 * 864e5)) throw bad('授業日は1週間先までしか選べません。');
      lessonDate = b.lessonDate;
    }
    if (counters.posts.get().n >= LIMITS.posts) throw new HttpError(507, '掲示板がいっぱいです。先生に古い投稿の削除を頼んでください。');
    const id = newId();
    q.insPost.run(id, b.subject, b.kind, text, me, now, lessonDate);
    bump();
    return send(res, 201, { id });
  }

  if ((m = route.match(/^posts\/([A-Za-z0-9_-]{1,40})\/status$/)) && req.method === 'POST') {
    const b = await readBody(req);
    const post = q.post.get(m[1]);
    if (!post) throw new HttpError(404, 'この投稿は削除されました。');
    if (!STATUSES.has(b.status)) throw bad('状態の指定が正しくありません。');
    const own = post.owner === me;
    if (!(teacher || (own && b.status !== 'explained'))) throw new HttpError(403, '変更できるのは先生か質問した人だけです。');
    q.setStatus.run(b.status, now, post.id);
    bump();
    return send(res, 200, { ok: true });
  }

  if ((m = route.match(/^posts\/([A-Za-z0-9_-]{1,40})\/bulb$/)) && req.method === 'POST') {
    const post = q.post.get(m[1]);
    if (!post) throw new HttpError(404, 'この投稿は削除されました。');
    let on;
    if (q.hasBulb.get(post.id, me)) { q.delBulb.run(post.id, me); on = false; } else { q.addBulb.run(post.id, me, now); on = true; }
    bump();
    return send(res, 200, { on });
  }

  if ((m = route.match(/^posts\/([A-Za-z0-9_-]{1,40})$/)) && req.method === 'DELETE') {
    const post = q.post.get(m[1]);
    if (!post) return send(res, 200, { ok: true });
    if (!(teacher || post.owner === me)) throw new HttpError(403, '削除できるのは先生か質問した人だけです。');
    q.delPost.run(post.id);
    bump();
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && route === 'replies') {
    const b = await readBody(req);
    const post = q.post.get(String(b.postId || ''));
    if (!post) throw new HttpError(404, 'この投稿は削除されました。');
    let parent = null;
    if (b.parent) {
      const r = q.reply.get(String(b.parent));
      if (!r || r.post_id !== post.id) throw bad('返信先のコメントは削除されました。');
      parent = r.id;
    }
    const text = cleanText(b.text, 1200, '返信');
    if (counters.replies.get().n >= LIMITS.replies) throw new HttpError(507, '掲示板がいっぱいです。先生に古い投稿の削除を頼んでください。');
    const role = teacher ? 'teacher' : post.owner === me ? 'asker' : 'classmate';
    const id = newId();
    q.insReply.run(id, post.id, parent, role, text, me, now);
    bump();
    return send(res, 201, { id });
  }

  if (req.method === 'POST' && route === 'tasks') {
    const b = await readBody(req);
    if (!SUBJECTS.has(b.subject)) throw bad('科目を選んでください。');
    const title = cleanText(b.title, 160, '課題名');
    if (!validDate(b.due)) throw bad('締切日を選んでください。');
    const note = typeof b.note === 'string' && b.note.trim() ? cleanText(b.note, 300, 'メモ') : '';
    if (counters.tasks.get().n >= LIMITS.tasks) throw new HttpError(507, '課題リストがいっぱいです。');
    const id = newId();
    q.insTask.run(id, b.subject, title, b.due, note, me, now);
    bump();
    return send(res, 201, { id });
  }

  if ((m = route.match(/^tasks\/([A-Za-z0-9_-]{1,40})$/)) && req.method === 'DELETE') {
    const t = q.task.get(m[1]);
    if (!t) return send(res, 200, { ok: true });
    if (!(teacher || t.owner === me)) throw new HttpError(403, '削除できるのは先生か追加した人だけです。');
    q.delTask.run(t.id);
    bump();
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && route === 'live') {
    const b = await readBody(req);
    const m2 = /^(\d{4}-\d{2}-\d{2})_([a-z0-9-]{1,20})_(\d{1,2})$/.exec(String(b.session || ''));
    const session = m2 && sessionsOn(m2[1]).find((s) => s.id === b.session);
    if (!session) throw bad('この授業は時間割にありません。');
    const today = tokyoDate(now);
    if (session.date > today) throw bad('この授業はまだ始まっていません。');
    if (session.date < tokyoDate(now - 14 * 864e5)) throw bad('この授業にはもうコメントできません。');
    if (session.date === today && now < tokyoMs(today, periodOf(session.periods[0]).start) - 10 * 60 * 1000) {
      throw bad('この授業はまだ始まっていません。');
    }
    const pinned = b.pinned === true;
    if (pinned && !teacher) throw new HttpError(403, 'お知らせ投稿は先生だけができます。');
    const text = cleanText(b.text, 500, pinned ? 'お知らせ' : 'コメント');
    let parent = null;
    if (b.parent) {
      const pm = q.liveMsg.get(String(b.parent));
      if (!pm || pm.session !== session.id) throw bad('返信先のコメントは削除されました。');
      parent = pm.id;
    }
    if (counters.live.get().n >= LIMITS.live) throw new HttpError(507, '掲示板がいっぱいです。先生に古い投稿の削除を頼んでください。');
    const id = newId();
    q.insLive.run(id, session.id, session.date, teacher ? 'teacher' : 'classmate', pinned ? 1 : 0, text, me, now, parent);
    bump();
    return send(res, 201, { id });
  }

  if ((m = route.match(/^live\/([A-Za-z0-9_-]{1,40})$/)) && req.method === 'PATCH') {
    const b = await readBody(req);
    const msg = q.liveMsg.get(m[1]);
    if (!msg) throw new HttpError(404, 'このコメントは削除されました。');
    if (msg.owner !== me) throw new HttpError(403, '編集できるのは書いた人だけです。');
    if (msg.date < tokyoDate(now - 14 * 864e5)) throw bad('この授業にはもうコメントできません。');
    const text = cleanText(b.text, 500, msg.pinned ? 'お知らせ' : 'コメント');
    q.editLive.run(text, now, msg.id);
    bump();
    return send(res, 200, { ok: true });
  }

  if ((m = route.match(/^live\/([A-Za-z0-9_-]{1,40})\/react$/)) && req.method === 'POST') {
    const b = await readBody(req);
    const msg = q.liveMsg.get(m[1]);
    if (!msg) throw new HttpError(404, 'このコメントは削除されました。');
    const kind = String(b.kind || '');
    if (!REACTIONS.has(kind)) throw bad('リアクションの種類が正しくありません。');
    let on;
    if (q.hasReact.get(msg.id, me, kind)) { q.delReact.run(msg.id, me, kind); on = false; } else { q.addReact.run(msg.id, me, kind, now); on = true; }
    bump();
    return send(res, 200, { on });
  }

  if ((m = route.match(/^live\/([A-Za-z0-9_-]{1,40})$/)) && req.method === 'DELETE') {
    const msg = q.liveMsg.get(m[1]);
    if (!msg) return send(res, 200, { ok: true });
    if (!(teacher || msg.owner === me)) throw new HttpError(403, '削除できるのは先生か書いた人だけです。');
    q.delLive.run(msg.id);
    bump();
    return send(res, 200, { ok: true });
  }

  throw new HttpError(404, '見つかりません。');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'サーバーエラーです。もう一度試してください。' : e.message });
  });
});
server.requestTimeout = 40000;
server.listen(PORT, HOST, () => console.log(`Hikari Board API on http://${HOST}:${PORT}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); db.close(); process.exit(0); });
