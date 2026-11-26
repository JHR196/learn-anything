# learn-anything 优化版

基于 [ChenChenyaqi/learn-anything](https://github.com/ChenChenyaqi/learn-anything) v1.6.3（commit `83b33cb`）改造。

原版是一个 CLI：往 30 多种 AI 编程工具里写"教学协议"技能文件，让它们变成学习教练。
问题是没有图形界面，学习记录散在对话里，进度不可见。

这个版本加了独立的学习仪表盘，把「讲解 / 练习 / 测验 / 进度」四件事收进一个网页。

---

## 改动清单

### 1. 仪表盘汉化

| 文件 | 改动 |
| :--- | :--- |
| `packages/cli/site/index.html` | `lang="zh-CN"`、标题改「学习仪表盘」、移除 Google Fonts 外链 |
| `packages/cli/site/src/composables/locales/zh-CN.ts` | 补 `sidebar.topicList`、`topic.masteredShort` 等键 |
| `packages/cli/site/src/components/sidebar/SidebarDashboard.vue` | 硬编码 `Topics` 改用 `t()` |
| `packages/cli/src/scripts/render.mts` | CLI 输出改中文 |
| `packages/cli/src/scripts/status.mts` | 按 `LANG` / `LC_ALL` 判定语言 |

### 2. 默认深色 + 去纯白

| 文件 | 改动 |
| :--- | :--- |
| `packages/cli/site/src/composables/useDarkMode.ts` | 未选择时默认深色，不再跟随系统 |
| `packages/cli/site/index.html` | `<head>` 内联脚本，CSS 加载前打 `dark` 类，消除首屏闪白 |
| `packages/cli/site/src/styles/main.css` | 浅色模式底色 `#ffffff` → `#f7f6f4`（暖灰），卡片仍近白 |

### 3. 内嵌学习教练（核心新增）

**`packages/cli/site/src/components/chat/ChatPanel.vue`**（新建，约 700 行）

右下角浮动按钮 → 460×640 对话面板：

- 流式渲染，Markdown 走项目自带的 `utils/markdown.ts`（markdown-it + DOMPurify）
- 顶部模型下拉框，从 `/api/models` 实时拉取候选，选择存 `localStorage['learn-anything-chat-model']`
- 「存为笔记」：把整段对话写成 `sessions/<域>/<概念>-日期.md`
- 「出练习」：让模型返回结构化 JSON，预览后写入 `exercises/<概念>/README.md` + `starter.py`

**`packages/cli/site/serve.mjs`**（改动最大）

原版只有 GET 只读接口。新增四个：

| 接口 | 方法 | 作用 |
| :--- | :--- | :--- |
| `/api/chat` | POST | SSE 流式代理到任意 OpenAI 兼容端点 |
| `/api/models` | GET | 拉上游模型清单，过滤非对话模型，缓存 5 分钟 |
| `/api/write` | POST | 三种 `kind`：`session` 写笔记 / `exercise` 写练习 / `progress` 改进度 |

配置从 `.learn/llm.env` 读，环境变量优先：

```bash
LEARN_LLM_BASE_URL=https://api.muzeai.top/v1
LEARN_LLM_API_KEY=sk-...
LEARN_LLM_MODEL=gpt-6.2-sol
```

`buildSystemPrompt()` 里固化了中文教学协议：

> 叙述全部简体中文；专有名词保留英文但必须解释成「英文（中文全称：它是什么、用来干什么）」；
> 结构固定为 定位 → 核心机制 → 类比 → 命令示例 → 常见误解 → 2 个检查问题 → 下一步。

### 4. 测验交卷自动回写进度

| 文件 | 改动 |
| :--- | :--- |
| `packages/cli/site/src/components/quiz/results/QuizResults.vue` | 挂载时按正确率 POST `/api/write` |
| `packages/cli/site/src/components/quiz/QuizPlayView.vue` | 透传 `conceptSlug` / `topicSlug` |
| `packages/cli/site/src/components/quiz/QuizModal.vue` | 传 `quizDeck.concept_slug` |

折算规则：

| 正确率 | confidence | practice_count | status |
| :--- | :--- | :--- | :--- |
| ≥ 80% | +0.12 | +1 | `in_progress` |
| 50–79% | +0.05 | +1 | `needs_practice` |
| < 50% | 不变 | 不变 | `needs_practice` |

原版是只读的——刷完题判完分就丢，进度永远不动。

---

## 目录结构（改动部分）

```
packages/cli/
├── site/                                    # 未构建的源码
│   ├── index.html                           # 改：标题、lang、防白闪脚本
│   ├── serve.mjs                            # 改：+3 个 API、+LLM 代理
│   └── src/
│       ├── App.vue                          # 改：挂 ChatPanel + 浮动按钮
│       ├── components/chat/ChatPanel.vue    # 新
│       ├── components/quiz/results/QuizResults.vue   # 改：进度回写
│       ├── composables/useDarkMode.ts       # 改：默认深色
│       ├── composables/locales/zh-CN.ts     # 改：补键
│       └── styles/main.css                  # 改：暖灰底 + 浮动按钮样式
├── site-dist/                               # 已构建产物（可直接跑，勿手改）
└── src/scripts/{render,status}.mts          # 改：中文输出
```

---

## 运行

Linux / macOS：

```bash
pnpm install
pnpm -F learn-anything-cli build

# 准备一个学习项目
mkdir my-learning && cd my-learning
node ../packages/cli/bin/learn-anything.js init .

# 写模型配置
mkdir -p .learn
cat > .learn/llm.env <<'EOF'
LEARN_LLM_BASE_URL=https://api.muzeai.top/v1
LEARN_LLM_API_KEY=sk-你的key
LEARN_LLM_MODEL=gpt-6.2-sol
EOF
chmod 600 .learn/llm.env

# 启动
node ../packages/cli/bin/learn-anything.js serve . --port 4180
```

浏览器开 http://127.0.0.1:4180

Windows 下 `bin/learn-anything.js` 换成 `node packages\cli\bin\learn-anything.js`，路径分隔符自行调整。`serve.mjs` 用的是 Node 原生 API，没有平台专属依赖。

---

## 数据格式

学习数据全在 `<项目>/.learn/topics/<slug>/`：

```
state.json                        # schema v1，所有概念进度
sessions/<域>/<概念>-<日期>.md    # 讲解笔记
exercises/<概念>/README.md        # 练习说明
exercises/<概念>/starter.py      # 起始代码
quizzes/<概念>/<概念>-quiz-*.json # 题库（schema v1）
```

`state.json` 里每个概念：

```json
{
  "name": "端口扫描与服务识别",
  "slug": "port-scanning",
  "status": "unexplored",
  "confidence": 0,
  "practice_count": 0,
  "explain_count": 0,
  "details": []
}
```

`status` 取值：`unexplored` / `in_progress` / `needs_practice` / `mastered`

判定 `mastered` 需要 `confidence > 0.7` 且 `practice_count ≥ 2`。

---

## 已知问题

1. **练习不能在网页里编辑**——只能预览、写入磁盘，然后用本地编辑器写。要支持在线编辑得再加代码编辑器组件和沙箱执行。
2. **模型列表不跨端点**——下拉框只列当前 `LEARN_LLM_BASE_URL` 下的模型。换供应商要改 `llm.env` 重启。
3. **`safeSegment()` 过滤有限**——路径净化只替换 `/ \ : * ? " < > |` 和 `..`，主题目录必须真实存在才允许写入。生产环境用还需要更严格的边界检查。
4. **输出上限固定**——对话 4096 tokens，练习模式 8000。个别模型对上限的接受方式不同，报错就调 `serve.mjs` 里的 `max_tokens`。
5. **JSON 提取不能用围栏正则**——readme 内容常含 ` ```python ` 代码块，非贪婪匹配 ` ```(json)?...``` ` 会提前闭合。必须取首个 `{` 到末个 `}`。

---

## 原项目

- 仓库：https://github.com/ChenChenyaqi/learn-anything
- 许可：见 `LICENSE`
- 本副本未改动原项目的核心教学协议逻辑，只加了图形界面和写入能力。