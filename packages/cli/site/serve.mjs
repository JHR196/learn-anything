#!/usr/bin/env node
/* global process, setInterval, clearInterval, setTimeout, clearTimeout, URL, Buffer, fetch, TextDecoder */
import { createServer } from 'node:http';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  watch,
  openSync,
  readSync,
  closeSync,
  mkdirSync,
} from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = __dirname;
const TOPICS_DIR = process.env.TOPICS_DIR || join(__dirname, '..', '..', '.learn', 'topics');
const PORT = parseInt(process.env.PORT || '24278', 10);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};


/* ------------------------------------------------------------------ */
/*  LLM config (.learn/llm.env or LEARN_LLM_* env vars)                */
/* ------------------------------------------------------------------ */

const LLM_ENV_FILE = join(dirname(TOPICS_DIR), 'llm.env');

function loadLlmConfig() {
  const cfg = {
    baseUrl: process.env.LEARN_LLM_BASE_URL || '',
    apiKey: process.env.LEARN_LLM_API_KEY || '',
    model: process.env.LEARN_LLM_MODEL || '',
  };
  if (existsSync(LLM_ENV_FILE)) {
    try {
      for (const line of readFileSync(LLM_ENV_FILE, 'utf-8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
        if (!m) continue;
        const key = m[1];
        const val = m[2].trim();
        if (key === 'LEARN_LLM_BASE_URL' && !cfg.baseUrl) cfg.baseUrl = val;
        if (key === 'LEARN_LLM_API_KEY' && !cfg.apiKey) cfg.apiKey = val;
        if (key === 'LEARN_LLM_MODEL' && !cfg.model) cfg.model = val;
      }
    } catch {
      /* ignore malformed env file */
    }
  }
  return cfg;
}

function buildExercisePrompt(ctx) {
  const parts = [
    '你是 Learn Anything 的练习设计器，为「网络安全」主题生成一道可动手的练习。',
    '',
    '只输出一个 JSON 对象，不要任何前置说明、不要 Markdown 代码围栏、不要注释。格式：',
    '{"concept":"概念名","title":"练习标题","difficulty":"初级|中级|高级",',
    ' "readme":"Markdown 正文：目标 / 背景 / 要求清单 / 提示 / 相关概念",',
    ' "starter_filename":"starter.py","starter_code":"带 TODO 注释和自测入口的起始代码"}',
    '',
    '要求：',
    '- readme 用简体中文；专有名词保留英文并解释。',
    '- starter_code 必须能直接运行（不报语法错误），并把 TODO 标在需要学员填的地方。',
    '- 练习要能在本机独立跑，不依赖真实目标；用本地文件、示例数据或 127.0.0.1 靶场。',
    '- 代码里的字符串、注释可以用中文；函数名和变量名保持英文。',
  ];
  if (ctx && ctx.conceptName) parts.push('', `目标概念：${ctx.conceptName}`);
  return parts.join('\n');
}

function buildSystemPrompt(ctx) {
  const parts = [
    '你是 Learn Anything 的中文学习教练，正在教学「网络安全」主题。',
    '',
    '输出规则：',
    '- 叙述、解释、结论全部用简体中文；代码、命令、字段名、路径保持原样。',
    '- 专有名词保留英文原形，但首次出现必须解释：写成「英文（中文全称：它是什么、用来干什么）」。',
    '  不要只丢缩写。',
    '- 用 Markdown 输出，可用小标题、表格、代码块、列表。',
    '- 讲解结构：定位 → 核心机制 → 类比 → 代码/命令示例 → 常见误解 → 2 个检查问题 → 下一步建议。',
    '- 不要寒暄，不要重复用户问题，直接给内容。',
    '- 涉及攻击技术时按授权测试/靶场语境给出可操作细节。',
  ];
  if (ctx && ctx.topicName) parts.push('', `当前主题：${ctx.topicName}`);
  if (ctx && ctx.conceptName) parts.push(`当前概念：${ctx.conceptName}`);
  if (ctx && ctx.domainName) parts.push(`所属知识域：${ctx.domainName}`);
  return parts.join('\n');
}


/* ------------------------------------------------------------------ */
/*  API: write (保存讲解笔记 / 更新学习进度)                            */
/* ------------------------------------------------------------------ */

function safeSegment(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\.\./g, '-')
    .trim()
    .slice(0, 120);
}

function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readJsonBody(req, res) {
  return new Promise((resolve) => {
    let raw = '';
    req
      .on('data', (c) => {
        raw += c;
        if (raw.length > 4_000_000) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '请求体过大' }));
          req.destroy();
          resolve(null);
        }
      })
      .on('end', () => {
        try {
          resolve(JSON.parse(raw || '{}'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'JSON 解析失败' }));
          resolve(null);
        }
      })
      .on('error', () => resolve(null));
  });
}

async function handleWrite(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '仅支持 POST' }));
    return;
  }

  const payload = await readJsonBody(req, res);
  if (!payload) return;

  const topicSlug = safeSegment(payload.topicSlug);
  const topicDir = join(TOPICS_DIR, topicSlug);
  if (!topicSlug || !existsSync(topicDir)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `主题不存在: ${topicSlug}` }));
    return;
  }

  const kind = payload.kind;

  /* ---- 保存讲解会话为 markdown ---- */
  if (kind === 'session') {
    const domainSlug = safeSegment(payload.domainSlug || 'general');
    const conceptName = safeSegment(payload.conceptName || '会话');
    const content = String(payload.content || '');
    if (!content.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '内容为空' }));
      return;
    }
    const dir = join(topicDir, 'sessions', domainSlug);
    mkdirSync(dir, { recursive: true });
    const fileName = `${conceptName}-${todayStamp()}.md`;
    const filePath = join(dir, fileName);
    writeFileSync(filePath, content, 'utf-8');
    searchIndexCache = null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        path: `/topics/${topicSlug}/sessions/${domainSlug}/${fileName}`,
        file: filePath,
      }),
    );
    return;
  }

  /* ---- 写入练习三件套 ---- */
  if (kind === 'exercise') {
    const conceptSlug = safeSegment(payload.conceptSlug || 'exercise');
    const readme = String(payload.readme || '');
    const starterName = safeSegment(payload.starterFilename || 'starter.py');
    const starterCode = String(payload.starterCode || '');
    if (!readme.trim() || !starterCode.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'readme 或 starterCode 为空' }));
      return;
    }
    const dir = join(topicDir, 'exercises', conceptSlug);
    mkdirSync(dir, { recursive: true });
    const written = [];
    const readmePath = join(dir, 'README.md');
    writeFileSync(readmePath, readme, 'utf-8');
    written.push(readmePath);
    const starterPath = join(dir, starterName);
    writeFileSync(starterPath, starterCode, 'utf-8');
    written.push(starterPath);
    searchIndexCache = null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        dir,
        files: written,
        path: `/topics/${topicSlug}/exercises/${conceptSlug}/README.md`,
      }),
    );
    return;
  }

  /* ---- 更新 state.json 里某个概念的进度 ---- */
  if (kind === 'progress') {
    const conceptSlug = safeSegment(payload.conceptSlug);
    const statePath = join(topicDir, 'state.json');
    if (!conceptSlug || !existsSync(statePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '概念或 state.json 不存在' }));
      return;
    }
    let state;
    try {
      state = JSON.parse(readFileSync(statePath, 'utf-8'));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'state.json 解析失败' }));
      return;
    }
    let hit = null;
    for (const d of state.domains || []) {
      for (const c of d.concepts || []) {
        if (c.slug === conceptSlug) {
          hit = c;
          break;
        }
      }
      if (hit) break;
    }
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `概念不存在: ${conceptSlug}` }));
      return;
    }

    const delta = payload.delta || {};
    const before = { confidence: hit.confidence, practice_count: hit.practice_count, status: hit.status };
    if (typeof delta.confidence === 'number') {
      hit.confidence = Math.max(0, Math.min(1, Number((hit.confidence + delta.confidence).toFixed(2))));
    }
    if (typeof delta.practice_count === 'number') {
      hit.practice_count = Math.max(0, hit.practice_count + delta.practice_count);
    }
    if (typeof delta.status === 'string') hit.status = delta.status;
    if (delta.touch === 'practice') hit.last_practiced = todayStamp();
    if (delta.touch === 'explain') hit.last_explained = todayStamp();

    writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf-8');
    searchIndexCache = null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, concept: conceptSlug, before, after: {
      confidence: hit.confidence, practice_count: hit.practice_count, status: hit.status } }));
    return;
  }

  res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: `未知 kind: ${kind}` }));
}


/* ------------------------------------------------------------------ */
/*  API: 可选模型列表                                                   */
/* ------------------------------------------------------------------ */

const NON_CHAT =
  /(embedding|rerank|tts|asr|ocr|image|livetranslate|realtime|wanx|audio|voice|video|character|speech|cosyvoice|paraformer|sambert|sensevoice)/i;

let modelsCache = { at: 0, data: null };

async function handleModels(req, res) {
  const cfg = loadLlmConfig();
  const fallback = {
    current: cfg.model,
    models: [cfg.model, 'deepseek-v4-pro', 'qwen3.8-max', 'kimi-k3.1-pro'].filter(Boolean),
  };
  if (!cfg.baseUrl || !cfg.apiKey) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(fallback));
    return;
  }

  if (modelsCache.data && Date.now() - modelsCache.at < 300_000) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...modelsCache.data, current: cfg.model }));
    return;
  }

  try {
    const upstream = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/models', {
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
    });
    if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
    const payload = await upstream.json();
    const ids = (payload.data || [])
      .map((m) => m && m.id)
      .filter((id) => typeof id === 'string' && id && !NON_CHAT.test(id));
    const unique = [...new Set(ids)].sort();
    const data = { models: unique.length ? unique : fallback.models };
    modelsCache = { at: Date.now(), data };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...data, current: cfg.model }));
  } catch {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(fallback));
  }
}

/* ------------------------------------------------------------------ */
/*  API: chat proxy (SSE)                                              */
/* ------------------------------------------------------------------ */

async function handleChat(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '仅支持 POST' }));
    return;
  }

  const cfg = loadLlmConfig();
  if (!cfg.baseUrl || !cfg.apiKey) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error:
          '未配置模型。在 .learn/llm.env 写入 LEARN_LLM_BASE_URL、LEARN_LLM_API_KEY、LEARN_LLM_MODEL 后重启服务。',
      }),
    );
    return;
  }

  let raw = '';
  try {
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2_000_000) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请求体过大' }));
        return;
      }
    }
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '读取请求失败' }));
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'JSON 解析失败' }));
    return;
  }

  const history = Array.isArray(payload.messages) ? payload.messages.slice(-20) : [];
  const messages = history
    .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 20000) }));
  if (messages.length === 0) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'messages 为空' }));
    return;
  }

  const model = typeof payload.model === 'string' && payload.model ? payload.model : cfg.model;
  const isExercise = payload.mode === 'exercise';
  const body = JSON.stringify({
    model,
    stream: true,
    // 练习模式要吐整段 readme + 代码，默认额度会截断
    max_tokens: typeof payload.maxTokens === 'number' ? payload.maxTokens : isExercise ? 8000 : 4096,
    messages: [
      {
        role: 'system',
        content:
          payload.mode === 'exercise'
            ? buildExercisePrompt({ ...(payload.context || {}), conceptName: payload.conceptName })
            : buildSystemPrompt(payload.context),
      },
      ...messages,
    ],
  });

  let upstream;
  try {
    upstream = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body,
    });
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `上游不可达: ${String(err).slice(0, 200)}` }));
    return;
  }

  if (!upstream.ok || !upstream.body) {
    let detail = '';
    try {
      detail = (await upstream.text()).slice(0, 400);
    } catch {
      /* ignore */
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: `上游 ${upstream.status}: ${detail}` }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            res.write(`data: ${JSON.stringify({ delta })}\n\n`);
          }
        } catch {
          /* skip unparsable frame */
        }
      }
    }
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: String(err).slice(0, 200) })}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Detect whether a file is binary by inspecting its content (Git heuristic).
 * Reads only the first 8 000 bytes; a NUL byte (0x00) means binary.
 * Returns false on read errors so files are never hidden by accident.
 */
function isBinaryFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(8000);
    const bytesRead = readSync(fd, buf, 0, 8000, 0);
    return buf.slice(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

const EXCLUDED_NAMES = new Set(['.learn', '.git', '.idea', 'node_modules']);

function isExcluded(name) {
  return name.startsWith('.') || EXCLUDED_NAMES.has(name);
}

function walkDir(dirPath, relativePrefix, includeBinary, filterFn, results) {
  if (!existsSync(dirPath)) return;
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (isExcluded(entry.name) || entry.isSymbolicLink()) continue;
    const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkDir(join(dirPath, entry.name), relativePath, includeBinary, filterFn, results);
    } else if (entry.isFile()) {
      if (filterFn(entry.name) && (includeBinary || !isBinaryFile(join(dirPath, entry.name)))) {
        results.push(relativePath);
      }
    }
  }
}

function scanTopicFiles(topicDir) {
  const files = { sessions: [], exercises: [], quizzes: [] };
  walkDir(
    join(topicDir, 'sessions'),
    'sessions',
    true,
    (name) => name.toLowerCase().endsWith('.md'),
    files.sessions,
  );
  walkDir(join(topicDir, 'exercises'), 'exercises', false, () => true, files.exercises);
  walkDir(
    join(topicDir, 'quizzes'),
    'quizzes',
    true,
    (name) => name.toLowerCase().endsWith('.json'),
    files.quizzes,
  );
  return files;
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveStatic(res, pathname) {
  const rawPath = join(STATIC_DIR, pathname);
  const filePath = resolve(rawPath);
  if (!filePath.startsWith(resolve(STATIC_DIR))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  try {
    const stat = statSync(filePath);
    if (stat.isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    const content = readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(content);
  } catch {
    res.writeHead(500);
    res.end('Internal Server Error');
  }
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function safeReadText(filePath) {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  File watcher → SSE                                                 */
/* ------------------------------------------------------------------ */

const sseClients = new Set();

function broadcastReload() {
  searchIndexCache = null;
  for (const res of sseClients) {
    try {
      res.write('data: reload\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}

let heartbeatTimer = null;

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
    if (sseClients.size === 0) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }, 15000);
}

let watcherReady = false;

function startWatcher() {
  if (watcherReady) return;
  watcherReady = true;
  try {
    let timer;
    watch(TOPICS_DIR, { recursive: true }, (_event, _filename) => {
      clearTimeout(timer);
      timer = setTimeout(broadcastReload, 200);
    });
  } catch {
    // topics dir may not exist yet
  }
}

/* ------------------------------------------------------------------ */
/*  API: topic summaries                                               */
/* ------------------------------------------------------------------ */

function buildTopicSummaries() {
  const summaries = [];
  if (!existsSync(TOPICS_DIR)) return summaries;
  const entries = readdirSync(TOPICS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slug = entry.name;
    const state = safeReadJson(join(TOPICS_DIR, slug, 'state.json'));
    if (!state) continue;
    const allConcepts = (state.domains || []).flatMap((d) => d.concepts || []);
    const total = allConcepts.length;
    const mastered = allConcepts.filter((c) => c.status === 'mastered').length;
    summaries.push({
      slug,
      name: state.topic || slug,
      domainCount: (state.domains || []).length,
      totalConcepts: total,
      masteredCount: mastered,
      percentage: total > 0 ? Math.round((mastered / total) * 100) : 0,
    });
  }
  summaries.sort((a, b) => a.name.localeCompare(b.name));
  return summaries;
}

/* ------------------------------------------------------------------ */
/*  API: topic data (state, knowledge-map, file tree)                  */
/* ------------------------------------------------------------------ */

function buildTopicData(slug) {
  const topicDir = join(TOPICS_DIR, slug);
  if (!existsSync(topicDir)) return null;

  const state = safeReadJson(join(topicDir, 'state.json'));
  const knowledgeMap = safeReadText(join(topicDir, 'knowledge-map.md')) || '';
  const files = scanTopicFiles(topicDir);

  return { state, knowledgeMap, files };
}

/** Read and return a single quiz deck JSON file with path traversal protection. */
function serveQuizDeck(res, topic, restPath) {
  const topicDir = join(TOPICS_DIR, topic);
  if (!existsSync(topicDir)) {
    return json(res, { error: 'Topic not found' }, 404);
  }
  if (restPath.includes('..')) {
    return json(res, { error: 'Forbidden' }, 403);
  }
  const quizzesRoot = resolve(join(topicDir, 'quizzes'));
  const filePath = resolve(join(quizzesRoot, restPath));
  if (!filePath.startsWith(quizzesRoot)) {
    return json(res, { error: 'Forbidden' }, 403);
  }
  if (!existsSync(filePath)) {
    return json(res, { error: 'Quiz not found' }, 404);
  }
  const data = safeReadJson(filePath);
  if (!data) {
    return json(res, { error: 'Quiz not found' }, 404);
  }
  return json(res, data);
}

/* ------------------------------------------------------------------ */
/*  API: search index                                                  */
/* ------------------------------------------------------------------ */

let searchIndexCache = null;

/** Map both domain and concept slugs → display names from a topic's state. */
function buildSlugNameMap(state) {
  const map = new Map();
  for (const domain of (state && state.domains) || []) {
    map.set(domain.slug, domain.name);
    for (const concept of domain.concepts || []) {
      map.set(concept.slug, concept.name);
    }
  }
  return map;
}

/** Collect `.md` files at root or exactly one subdirectory deep — matching the
    sidebar's two-level navigation tree (deeper nesting is not displayed, so not indexed). */
function collectMarkdownFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const subDir = join(dir, entry.name);
      for (const f of readdirSync(subDir, { withFileTypes: true })) {
        if (f.isFile() && f.name.endsWith('.md')) out.push(`${entry.name}/${f.name}`);
      }
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(entry.name);
    }
  }
  return out;
}

const HEADING_RE = /^(#{1,6})\s+(.+)$/;

/** Extract ATX headings (level 1–6), skipping fenced code blocks. */
function extractHeadings(content) {
  const out = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(HEADING_RE);
    if (!m) continue;
    const level = m[1].length;
    const title = m[2].replace(/\s+#+$/, '').trim();
    if (title) out.push({ title, level });
  }
  return out;
}

/** Build entries for one in-scope file: a filename pseudo-entry plus its headings. */
function buildFileEntries({ filePath, apiPath, topicSlug, topicName, section, kind }) {
  const entries = [];
  const baseName = filePath.split('/').pop().replace(/\.md$/, '');
  entries.push({ title: baseName, level: 0, path: apiPath, topicSlug, topicName, section, kind });
  const content = safeReadText(filePath);
  if (content) {
    for (const { title, level } of extractHeadings(content)) {
      entries.push({ title, level, path: apiPath, topicSlug, topicName, section, kind });
    }
  }
  return entries;
}

/** Build the full flat search index across all topics. */
function buildSearchIndex() {
  const index = [];
  if (!existsSync(TOPICS_DIR)) return index;
  for (const entry of readdirSync(TOPICS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const slug = entry.name;
    const topicDir = join(TOPICS_DIR, slug);
    const state = safeReadJson(join(topicDir, 'state.json'));
    const topicName = (state && state.topic) || slug;
    const slugName = buildSlugNameMap(state);

    // Session notes: sessions/**/*.md
    const sessionsDir = join(topicDir, 'sessions');
    for (const rel of collectMarkdownFiles(sessionsDir)) {
      const dirName = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '';
      const section = dirName ? slugName.get(dirName) || dirName : topicName;
      index.push(
        ...buildFileEntries({
          filePath: join(sessionsDir, rel),
          apiPath: `/topics/${slug}/sessions/${rel}`,
          topicSlug: slug,
          topicName,
          section,
          kind: 'note',
        }),
      );
    }

    // Knowledge map: knowledge-map.md
    const kmPath = join(topicDir, 'knowledge-map.md');
    if (existsSync(kmPath)) {
      index.push(
        ...buildFileEntries({
          filePath: kmPath,
          apiPath: `/topics/${slug}/knowledge-map.md`,
          topicSlug: slug,
          topicName,
          section: 'Knowledge Map',
          kind: 'knowledge-map',
        }),
      );
    }

    // Exercise docs: exercises/**/*.md
    const exercisesDir = join(topicDir, 'exercises');
    for (const rel of collectMarkdownFiles(exercisesDir)) {
      const dirName = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '';
      const section = dirName ? slugName.get(dirName) || dirName : topicName;
      index.push(
        ...buildFileEntries({
          filePath: join(exercisesDir, rel),
          apiPath: `/topics/${slug}/exercises/${rel}`,
          topicSlug: slug,
          topicName,
          section,
          kind: 'exercise',
        }),
      );
    }
  }
  return index;
}

function getSearchIndex() {
  if (!searchIndexCache) searchIndexCache = buildSearchIndex();
  return searchIndexCache;
}

/* ------------------------------------------------------------------ */
/*  API: file content                                                  */
/* ------------------------------------------------------------------ */

function serveFileContent(res, url) {
  const reqUrl = new URL(url, 'http://localhost');
  let relPath = reqUrl.searchParams.get('path');
  if (!relPath) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  // Convert API path to filesystem path
  // API paths like: /topics/javascript/sessions/language-basics/2026-06-14.md
  // Map to filesystem: TOPICS_DIR/javascript/sessions/language-basics/2026-06-14.md
  const match = relPath.match(/^\/topics\/(.+)/);
  if (!match) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const relativePart = match[1];
  if (relativePart.includes('..')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  let filePath = join(TOPICS_DIR, relativePart);
  filePath = resolve(filePath);
  if (!filePath.startsWith(resolve(TOPICS_DIR))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  try {
    const content = readFileSync(filePath, 'utf-8');
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  } catch {
    res.writeHead(500);
    res.end('Internal Server Error');
  }
}

/* ------------------------------------------------------------------ */
/*  HTTP Server                                                        */
/* ------------------------------------------------------------------ */

function handler(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // API routes
  if (pathname === '/api/write') {
    void handleWrite(req, res);
    return;
  }

  if (pathname === '/api/models') {
    void handleModels(req, res);
    return;
  }

  if (pathname === '/api/chat') {
    void handleChat(req, res);
    return;
  }

  if (pathname === '/api/topics') {
    return json(res, buildTopicSummaries());
  }

  const topicMatch = pathname.match(/^\/api\/topics\/([^/]+)$/);
  if (topicMatch) {
    const data = buildTopicData(decodeURIComponent(topicMatch[1]));
    if (!data) {
      return json(res, { error: 'Topic not found' }, 404);
    }
    return json(res, data);
  }

  const fileMatch = pathname.match(/^\/api\/file$/);
  if (fileMatch) {
    return serveFileContent(res, req.url);
  }

  const quizDeckMatch = pathname.match(/^\/api\/quizzes\/([^/]+)\/(.+)$/);
  if (quizDeckMatch) {
    return serveQuizDeck(
      res,
      decodeURIComponent(quizDeckMatch[1]),
      decodeURIComponent(quizDeckMatch[2]),
    );
  }

  if (pathname === '/api/search-index') {
    return json(res, getSearchIndex());
  }

  // SSE
  if (pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('data: connected\n\n');
    sseClients.add(res);
    startWatcher();
    startHeartbeat();
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // SPA fallback: serve index.html for non-file paths
  if (!pathname.includes('.') || pathname === '/') {
    const indexPath = join(STATIC_DIR, 'index.html');
    if (existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(indexPath, 'utf-8'));
      return;
    }
  }

  // Static files
  const cleanPath = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  serveStatic(res, cleanPath);
}

const server = createServer(handler);
server.listen(PORT, () => {
  process.stdout.write(`SITE_READY|http://localhost:${PORT}\n`);
  startWatcher();
});

server.on('close', () => {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
});
