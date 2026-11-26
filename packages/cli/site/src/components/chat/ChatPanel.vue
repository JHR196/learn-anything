<script setup lang="ts">
/**
 * ChatPanel.vue — 仪表盘内嵌对话学习面板
 *
 * 通过 /api/chat 调用后端模型代理（OpenAI 兼容，SSE 流式）。
 * 系统提示由服务端注入（中文教学协议、专有名词须解释、固定讲解结构）。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { renderMarkdown } from '@/utils/markdown';

interface Msg {
  role: 'user' | 'assistant';
  content: string;
  error?: boolean;
}

const props = defineProps<{
  open: boolean;
  topicSlug: string;
  topicName?: string;
}>();

const emit = defineEmits<{ close: [] }>();

const input = ref('');
const sending = ref(false);
const messages = ref<Msg[]>([]);
const scrollBox = ref<HTMLElement | null>(null);
const statusText = ref('');
const saving = ref(false);
const savedHint = ref('');
const showSave = ref(false);
const domainSlug = ref('recon-network');
const conceptName = ref('对话笔记');
const genExercise = ref(false);
const exerciseDraft = ref<{
  concept: string;
  title: string;
  difficulty: string;
  readme: string;
  starter_filename: string;
  starter_code: string;
} | null>(null);
const exerciseSaving = ref(false);
const exerciseHint = ref('');

const MODEL_KEY = 'learn-anything-chat-model';
const modelList = ref<string[]>([]);
const model = ref<string>(localStorage.getItem(MODEL_KEY) || '');
const modelLoading = ref(false);

function pickModel(m: string): void {
  model.value = m;
  localStorage.setItem(MODEL_KEY, m);
}

async function loadModels(): Promise<void> {
  if (modelLoading.value || modelList.value.length) return;
  modelLoading.value = true;
  try {
    const resp = await fetch('/api/models');
    const data = await resp.json();
    modelList.value = Array.isArray(data.models) ? data.models : [];
    if (!model.value) model.value = data.current || modelList.value[0] || '';
  } catch {
    /* 拉不到就沿用配置文件里的模型 */
  } finally {
    modelLoading.value = false;
  }
}

const hasMessages = computed(() => messages.value.length > 0);

function rendered(content: string): string {
  try {
    return renderMarkdown(content);
  } catch {
    return content
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
  }
}

async function scrollToBottom(): Promise<void> {
  await nextTick();
  const el = scrollBox.value;
  if (el) el.scrollTop = el.scrollHeight;
}

async function send(): Promise<void> {
  const text = input.value.trim();
  if (!text || sending.value) return;

  messages.value.push({ role: 'user', content: text });
  input.value = '';
  sending.value = true;
  statusText.value = '正在思考…';
  await scrollToBottom();

  const assistant: Msg = { role: 'assistant', content: '' };
  messages.value.push(assistant);

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: messages.value
          .filter((m) => !m.error && m.content)
          .map((m) => ({ role: m.role, content: m.content })),
        context: { topicName: props.topicName || '网络安全', topicSlug: props.topicSlug },
        ...(model.value ? { model: model.value } : {}),
      }),
    });

    if (!resp.ok) {
      const detail = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
      assistant.error = true;
      assistant.content = `请求失败：${detail.error ?? resp.status}`;
      statusText.value = '';
      return;
    }

    const reader = resp.body?.getReader();
    if (!reader) {
      assistant.error = true;
      assistant.content = '响应体为空';
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep).trim();
        buffer = buffer.slice(sep + 2);
        if (!frame.startsWith('data:')) continue;
        const data = frame.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data) as { delta?: string; error?: string };
          if (parsed.error) {
            assistant.error = true;
            assistant.content += `\n\n> 中断：${parsed.error}`;
          }
          if (parsed.delta) {
            assistant.content += parsed.delta;
            statusText.value = '';
            void scrollToBottom();
          }
        } catch {
          /* 跳过无法解析的帧 */
        }
      }
    }
  } catch (err) {
    assistant.error = true;
    assistant.content = `连接失败：${String(err).slice(0, 200)}`;
  } finally {
    sending.value = false;
    statusText.value = '';
    await scrollToBottom();
  }
}

/**
 * 从模型输出里抠出 JSON。
 * 不能用 ```(json)?...``` 围栏正则——readme 内部常含 ```python 代码块，
 * 非贪婪匹配会提前闭合，截出半截 JSON。直接取首个 { 到最后一个 }。
 */
function extractJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 让模型生成一道练习，返回结构化草稿 */
async function makeExercise(): Promise<void> {
  const concept = conceptName.value.trim() || '资产测绘与信息收集';
  if (genExercise.value) return;
  genExercise.value = true;
  exerciseDraft.value = null;
  exerciseHint.value = '正在设计练习…';

  const prompt = `为概念「${concept}」设计一道可以在我本机独立完成的练习。严格按系统提示的 JSON 格式输出。`;

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'exercise',
        conceptName: concept,
        context: { topicName: props.topicName || '网络安全', topicSlug: props.topicSlug },
        ...(model.value ? { model: model.value } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    if (!resp.ok) {
      const detail = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
      exerciseHint.value = `生成失败：${detail.error ?? resp.status}`;
      return;
    }

    const reader = resp.body?.getReader();
    if (!reader) {
      exerciseHint.value = '响应体为空';
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let acc = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep).trim();
        buffer = buffer.slice(sep + 2);
        if (!frame.startsWith('data:')) continue;
        const data = frame.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data) as { delta?: string };
          if (parsed.delta) acc += parsed.delta;
        } catch {
          /* ignore */
        }
      }
    }

    const obj = extractJson(acc);
    if (!obj || typeof obj.readme !== 'string' || typeof obj.starter_code !== 'string') {
      exerciseHint.value = '模型返回的格式无法解析，重试一次试试';
      return;
    }
    exerciseDraft.value = {
      concept: String(obj.concept ?? concept),
      title: String(obj.title ?? concept),
      difficulty: String(obj.difficulty ?? '中级'),
      readme: obj.readme,
      starter_filename: String(obj.starter_filename ?? 'starter.py'),
      starter_code: obj.starter_code,
    };
    exerciseHint.value = '';
  } catch (err) {
    exerciseHint.value = `生成失败：${String(err).slice(0, 120)}`;
  } finally {
    genExercise.value = false;
  }
}

/** 把草稿写进 exercises/<概念>/ */
async function saveExercise(): Promise<void> {
  const d = exerciseDraft.value;
  if (!d || exerciseSaving.value) return;
  exerciseSaving.value = true;
  exerciseHint.value = '';
  try {
    const resp = await fetch('/api/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'exercise',
        topicSlug: props.topicSlug || 'cybersecurity',
        conceptSlug: d.concept,
        readme: d.readme,
        starterFilename: d.starter_filename,
        starterCode: d.starter_code,
      }),
    });
    const data = await resp.json();
    if (resp.ok && data.ok) {
      exerciseHint.value = `已写入 ${data.files?.length ?? 0} 个文件：${data.dir}`;
      exerciseDraft.value = null;
    } else {
      exerciseHint.value = `写入失败：${data.error ?? resp.status}`;
    }
  } catch (err) {
    exerciseHint.value = `写入失败：${String(err).slice(0, 120)}`;
  } finally {
    exerciseSaving.value = false;
  }
}

function reset(): void {
  messages.value = [];
  input.value = '';
  savedHint.value = '';
}

/** 把整段对话整理成会话笔记，写入 sessions/<域>/<概念>-日期.md */
async function saveSession(): Promise<void> {
  if (saving.value || !messages.value.length) return;
  const body = messages.value
    .filter((m) => !m.error && m.content.trim())
    .map((m) => (m.role === 'user' ? `### 提问\n\n${m.content}` : m.content))
    .join('\n\n---\n\n');
  if (!body.trim()) return;

  const header = `# ${conceptName.value} — 学习会话\n\n> **日期：** ${new Date().toLocaleDateString('zh-CN')}\n> **主题：** ${props.topicName || '网络安全'}\n> **来源：** 仪表盘学习教练对话\n\n---\n\n`;
  saving.value = true;
  savedHint.value = '';
  try {
    const resp = await fetch('/api/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'session',
        topicSlug: props.topicSlug || 'cybersecurity',
        domainSlug: domainSlug.value,
        conceptName: conceptName.value,
        content: header + body + '\n',
      }),
    });
    const data = await resp.json();
    if (resp.ok && data.ok) {
      savedHint.value = `已保存到 ${data.path}`;
      showSave.value = false;
    } else {
      savedHint.value = `保存失败：${data.error ?? resp.status}`;
    }
  } catch (err) {
    savedHint.value = `保存失败：${String(err).slice(0, 120)}`;
  } finally {
    saving.value = false;
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

watch(
  () => props.open,
  (v) => {
    if (v) {
      void loadModels();
      void scrollToBottom();
    }
  },
);
</script>

<template>
  <transition name="chat-fade">
    <div v-if="open" class="chat-root">
      <header class="chat-head">
        <div class="chat-title">
          <span class="chat-dot" />
          <span>学习教练</span>
          <span class="chat-scope">{{ topicName || '网络安全' }}</span>
        </div>
        <div class="chat-model">
          <select
            :value="model"
            class="chat-model-select"
            :disabled="modelLoading"
            title="切换模型"
            @change="pickModel(($event.target as HTMLSelectElement).value)"
          >
            <option v-if="modelLoading" value="">加载中…</option>
            <option v-for="m in modelList" :key="m" :value="m">{{ m }}</option>
            <option v-if="!modelList.length && model" :value="model">{{ model }}</option>
          </select>
        </div>

        <div class="chat-actions">
          <button class="chat-btn" title="生成一道练习" @click="makeExercise">
            {{ genExercise ? '生成中…' : '出练习' }}
          </button>
          <button class="chat-btn" title="保存为笔记" @click="showSave = !showSave">存为笔记</button>
          <button class="chat-btn" title="清空对话" @click="reset">清空</button>
          <button class="chat-btn" title="关闭" @click="emit('close')">✕</button>
        </div>
      </header>

      <div v-if="showSave" class="chat-save">
        <label class="chat-save-row">
          <span>知识域</span>
          <select v-model="domainSlug" class="chat-save-input">
            <option value="foundations">安全基础与密码学</option>
            <option value="recon-network">侦察与网络攻防</option>
            <option value="web-api">Web 与 API 安全</option>
            <option value="host-ad">主机、内网与域</option>
            <option value="defense-ir">防御、检测与响应</option>
          </select>
        </label>
        <label class="chat-save-row">
          <span>概念名</span>
          <input v-model="conceptName" class="chat-save-input" placeholder="例如：端口扫描与服务识别" />
        </label>
        <button class="chat-save-btn" :disabled="saving" @click="saveSession">
          {{ saving ? '保存中…' : '写入笔记' }}
        </button>
      </div>

      <div v-if="savedHint" class="chat-saved">{{ savedHint }}</div>

      <div v-if="exerciseHint" class="chat-saved">{{ exerciseHint }}</div>

      <div v-if="exerciseDraft" class="chat-exercise">
        <div class="chat-exercise-head">
          <span class="chat-exercise-title">{{ exerciseDraft.title }}</span>
          <span class="chat-exercise-badge">{{ exerciseDraft.difficulty }}</span>
        </div>
        <div class="chat-exercise-body">
          <div class="chat-md prose-chat" v-html="rendered(exerciseDraft.readme)" />
          <p class="chat-exercise-file">{{ exerciseDraft.starter_filename }}</p>
          <pre class="chat-exercise-code">{{ exerciseDraft.starter_code }}</pre>
        </div>
        <div class="chat-exercise-actions">
          <button class="chat-save-btn" :disabled="exerciseSaving" @click="saveExercise">
            {{ exerciseSaving ? '写入中…' : '写入练习目录' }}
          </button>
          <button class="chat-btn" @click="exerciseDraft = null">丢弃</button>
        </div>
      </div>

      <div ref="scrollBox" class="chat-body">
        <div v-if="!hasMessages" class="chat-empty">
          <p class="chat-empty-title">在这里学，不用切窗口</p>
          <p class="chat-empty-hint">直接提问，或者粘贴一段代码 / 一条命令让我解释。</p>
          <div class="chat-suggests">
            <button
              v-for="s in [
                '讲一下端口扫描与服务识别',
                '刚才的 wildcard 检测逻辑再讲细一点',
                '给我出 3 道资产测绘的题',
                'CDN 源站发现有哪些手段',
              ]"
              :key="s"
              class="chat-suggest"
              @click="input = s"
            >
              {{ s }}
            </button>
          </div>
        </div>

        <div
          v-for="(m, i) in messages"
          :key="i"
          class="chat-msg"
          :class="m.role === 'user' ? 'chat-msg-user' : 'chat-msg-ai'"
        >
          <div class="chat-role">{{ m.role === 'user' ? '我' : '教练' }}</div>
          <div
            v-if="m.role === 'assistant' && !m.error"
            class="chat-md prose-chat"
            v-html="rendered(m.content || (sending ? '…' : ''))"
          />
          <div v-else class="chat-plain" :class="{ 'chat-err': m.error }">{{ m.content }}</div>
        </div>

        <div v-if="statusText" class="chat-status">{{ statusText }}</div>
      </div>

      <footer class="chat-foot">
        <textarea
          v-model="input"
          class="chat-input"
          rows="2"
          placeholder="提问…（Enter 发送，Shift+Enter 换行）"
          :disabled="sending"
          @keydown="onKeydown"
        />
        <button class="chat-send" :disabled="sending || !input.trim()" @click="send">
          {{ sending ? '…' : '发送' }}
        </button>
      </footer>
    </div>
  </transition>
</template>

<style scoped>
.chat-save {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-alt);
}

.chat-save-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--color-text-2);
}

.chat-save-row > span {
  width: 44px;
  flex: none;
}

.chat-save-input {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  padding: 5px 7px;
  border-radius: 6px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-elv);
  color: var(--color-text-1);
  font-family: inherit;
  outline: none;
}

.chat-save-btn {
  align-self: flex-end;
  font-size: 12px;
  font-weight: 600;
  padding: 5px 12px;
  border-radius: 6px;
  color: #fff;
  background: var(--color-brand-2);
  cursor: pointer;
}

.chat-save-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.chat-exercise {
  display: flex;
  flex-direction: column;
  max-height: 46%;
  min-height: 0;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-alt);
}

.chat-exercise-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px 4px;
}

.chat-exercise-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-1);
}

.chat-exercise-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--color-brand-2);
  background: var(--color-brand-soft);
}

.chat-exercise-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 12px 8px;
}

.chat-exercise-file {
  font-size: 10px;
  color: var(--color-text-3);
  margin: 8px 0 2px;
}

.chat-exercise-code {
  font-size: 11px;
  line-height: 1.5;
  padding: 8px;
  border-radius: 6px;
  background: var(--color-bg-elv);
  color: var(--color-text-1);
  overflow-x: auto;
  white-space: pre;
}

.chat-exercise-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 6px 12px 10px;
}

.chat-saved {
  font-size: 11px;
  padding: 6px 12px;
  color: var(--color-mastered);
  background: var(--color-bg-alt);
  border-bottom: 1px solid var(--color-border);
  word-break: break-all;
}

.chat-root {
  position: fixed;
  right: 24px;
  bottom: 24px;
  width: min(460px, calc(100vw - 32px));
  height: min(640px, calc(100vh - 48px));
  display: flex;
  flex-direction: column;
  background: var(--color-bg-elv);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: 0 18px 50px rgb(0 0 0 / 0.22);
  z-index: 60;
  overflow: hidden;
}

.chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-alt);
}

.chat-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-1);
}

.chat-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-brand-2);
}

.chat-scope {
  font-size: 11px;
  font-weight: 400;
  color: var(--color-text-3);
}

.chat-model {
  flex: 1;
  min-width: 0;
  display: flex;
  justify-content: flex-end;
}

.chat-model-select {
  max-width: 168px;
  font-size: 11px;
  padding: 2px 4px;
  border-radius: 6px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-elv);
  color: var(--color-text-2);
  font-family: inherit;
  outline: none;
  cursor: pointer;
}

.chat-actions {
  display: flex;
  gap: 4px;
  flex: none;
}

.chat-btn {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  color: var(--color-text-2);
  cursor: pointer;
}

.chat-btn:hover {
  background: var(--color-surface-hover);
  color: var(--color-text-1);
}

.chat-body {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.chat-empty {
  padding: 16px 6px;
}

.chat-empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-1);
  margin-bottom: 6px;
}

.chat-empty-hint {
  font-size: 12px;
  color: var(--color-text-2);
  margin-bottom: 14px;
}

.chat-suggests {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.chat-suggest {
  text-align: left;
  font-size: 12px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  color: var(--color-text-2);
  cursor: pointer;
  background: transparent;
}

.chat-suggest:hover {
  border-color: var(--color-brand-2);
  color: var(--color-text-1);
}

.chat-msg {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.chat-role {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-3);
}

.chat-msg-user .chat-plain {
  background: var(--color-brand-soft);
  border-radius: 10px;
  padding: 8px 10px;
  font-size: 13px;
  color: var(--color-text-1);
  white-space: pre-wrap;
  word-break: break-word;
}

.chat-md {
  font-size: 13px;
  line-height: 1.65;
  color: var(--color-text-1);
  word-break: break-word;
}

.chat-md :deep(h1),
.chat-md :deep(h2),
.chat-md :deep(h3),
.chat-md :deep(h4) {
  font-size: 13.5px;
  font-weight: 600;
  margin: 12px 0 6px;
}

.chat-md :deep(p) {
  margin: 6px 0;
}

.chat-md :deep(ul),
.chat-md :deep(ol) {
  margin: 6px 0 6px 18px;
}

.chat-md :deep(li) {
  margin: 3px 0;
}

.chat-md :deep(code) {
  font-size: 12px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--color-bg-alt);
}

.chat-md :deep(pre) {
  margin: 8px 0;
  padding: 10px;
  border-radius: 8px;
  overflow-x: auto;
  background: var(--color-bg-alt);
}

.chat-md :deep(pre code) {
  background: transparent;
  padding: 0;
}

.chat-md :deep(table) {
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 12px;
}

.chat-md :deep(th),
.chat-md :deep(td) {
  border: 1px solid var(--color-border);
  padding: 4px 8px;
}

.chat-md :deep(blockquote) {
  border-left: 2px solid var(--color-brand-2);
  padding-left: 10px;
  color: var(--color-text-2);
  margin: 8px 0;
}

.chat-plain {
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-1);
  white-space: pre-wrap;
}

.chat-err {
  color: #c0392b;
}

.chat-status {
  font-size: 12px;
  color: var(--color-text-3);
  padding-left: 2px;
}

.chat-foot {
  display: flex;
  gap: 8px;
  padding: 10px 12px;
  border-top: 1px solid var(--color-border);
  background: var(--color-bg-alt);
}

.chat-input {
  flex: 1;
  resize: none;
  font-size: 13px;
  line-height: 1.5;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-elv);
  color: var(--color-text-1);
  outline: none;
  font-family: inherit;
}

.chat-input:focus {
  border-color: var(--color-brand-2);
}

.chat-send {
  align-self: flex-end;
  padding: 7px 14px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  color: #fff;
  background: var(--color-brand-2);
  cursor: pointer;
}

.chat-send:disabled {
  opacity: 0.45;
  cursor: default;
}

.chat-fade-enter-active,
.chat-fade-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.chat-fade-enter-from,
.chat-fade-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
</style>