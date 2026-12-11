const DS_KEY_STORAGE = 'paperai-deepseek-key';
const DS_MODEL_STORAGE = 'paperai-deepseek-pdf-model';
const DS_CHAT_MODEL_STORAGE = 'paperai-deepseek-chat-model';
const DS_DEFAULT_MODEL = 'deepseek-v4-pro';

function getDeepSeekBaseUrl() {
  const cfg = window.PaperAIConfig?.deepseek || {};
  return (cfg.baseUrl || 'https://api.deepseek.com').replace(/\/$/, '');
}

function getDeepSeekModel() {
  const cfg = window.PaperAIConfig?.deepseek || {};
  return localStorage.getItem(DS_MODEL_STORAGE) || cfg.model || DS_DEFAULT_MODEL;
}

function getDeepSeekChatModel() {
  const cfg = window.PaperAIConfig?.deepseek || {};
  return localStorage.getItem(DS_CHAT_MODEL_STORAGE) || cfg.chatModel || DS_DEFAULT_MODEL;
}

function getDeepSeekApiKey() {
  return localStorage.getItem(DS_KEY_STORAGE) || '';
}

function setOrClearStorage(key, value) {
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
}

/** Empty model fields clear the override so the default model applies. */
function saveDeepSeekSettings(apiKey, model, chatModel) {
  setOrClearStorage(DS_KEY_STORAGE, apiKey);
  if (model !== undefined) setOrClearStorage(DS_MODEL_STORAGE, model);
  if (chatModel !== undefined) setOrClearStorage(DS_CHAT_MODEL_STORAGE, chatModel);
}

function loadDeepSeekSettingsIntoForm() {
  const keyEl = document.getElementById('ds-api-key');
  const modelEl = document.getElementById('ds-model');
  const chatModelEl = document.getElementById('ds-chat-model');
  const chatKeyEl = document.getElementById('chat-api-key-input');

  const apiKey = getDeepSeekApiKey();
  if (keyEl) keyEl.value = apiKey;
  if (chatKeyEl) chatKeyEl.value = apiKey;
  if (modelEl) modelEl.value = getDeepSeekModel();
  if (chatModelEl) chatModelEl.value = getDeepSeekChatModel();
}

function ensurePdfJsReady() {
  if (!window.pdfjsLib) throw new Error('PDF 解析库未加载');
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

async function extractPdfText(file, maxPages = 4, maxChars = 14000) {
  ensurePdfJsReady();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pages = Math.min(pdf.numPages, maxPages);
  let text = '';

  for (let i = 1; i <= pages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    text += content.items.map(item => item.str).join(' ') + '\n\n';
  }

  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) throw new Error('无法从 PDF 提取文本，可能为扫描版');
  return trimmed.slice(0, maxChars);
}

function parseJsonFromLLM(content) {
  const raw = (content || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('模型返回格式无法解析');
  }
}

async function postDeepSeekCompletion(body) {
  const apiKey = getDeepSeekApiKey();
  if (!apiKey) throw new Error('请先在「统计 → 站主设置」或 AI 问答页配置 DeepSeek API Key');

  let res;
  try {
    res = await fetch(`${getDeepSeekBaseUrl()}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接 DeepSeek API，请检查网络或 API 地址');
  }

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error?.message || data.message || `API 错误 (${res.status})`);
  }
  return res;
}

/** Structured JSON tasks: thinking disabled so temperature applies and replies stay fast. */
async function callDeepSeekJson(messages, options = {}) {
  const res = await postDeepSeekCompletion({
    model: getDeepSeekModel(),
    messages,
    stream: false,
    max_tokens: options.maxTokens ?? 1200,
    temperature: options.temperature ?? 0.1,
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
  });

  const data = await res.json().catch(() => ({}));
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error('API 未返回有效内容');
  return content;
}

/** Chat keeps thinking mode on; reasoning arrives via delta.reasoning_content before the answer. */
async function streamDeepSeekChat(messages, options = {}) {
  const res = await postDeepSeekCompletion({
    model: getDeepSeekChatModel(),
    messages,
    stream: true,
    max_tokens: options.maxTokens ?? 8192,
  });

  if (!res.body) throw new Error('API 未返回流式数据');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      const choiceDelta = parsed.choices?.[0]?.delta || {};
      if (choiceDelta.reasoning_content) {
        options.onThinking?.();
        continue;
      }
      const delta = choiceDelta.content;
      if (!delta) continue;
      fullText += delta;
      options.onDelta?.(fullText, delta);
    }
  }

  if (!fullText.trim()) throw new Error('API 未返回有效内容');
  return fullText.trim();
}

async function explainKnowledgeTerms(terms, context = {}) {
  const termList = terms.map(t => (t.term || '').trim()).filter(Boolean);
  if (!termList.length) throw new Error('请先填写至少一个名词');

  const prompt = `请解释以下学术或技术名词，每个解释不超过200字，语言简洁准确，面向有相关基础的学习者。
${context.title ? `相关论文标题：${context.title}` : ''}
${context.summary ? `论文摘要：${context.summary}` : ''}

名词列表：${termList.join('、')}

严格返回 JSON：
{
  "items": [
    { "term": "名词", "explanation": "不超过200字的中文解释" }
  ]
}

要求：
- items 数组顺序与名词列表一致，term 字段与输入名词对应
- 只返回 JSON，不要 markdown`;

  const content = await callDeepSeekJson([
    { role: 'system', content: '你是学术科普助手，用中文解释术语，只输出合法 JSON。' },
    { role: 'user', content: prompt },
  ], { maxTokens: Math.min(4000, 400 * termList.length + 400) });

  const parsed = parseJsonFromLLM(content);
  const items = parsed.items || [];
  const map = new Map(items.map(item => [item.term?.trim(), item.explanation?.trim()]));

  return terms.map(t => {
    const term = (t.term || '').trim();
    if (!term) return t;
    const explanation = map.get(term)
      || items.find(i => i.term?.trim() === term)?.explanation?.trim()
      || t.explanation
      || '';
    return { ...t, term, explanation };
  });
}

async function extractPaperMetadataFromPdf(file) {
  const pdfText = await extractPdfText(file);

  const prompt = `请从以下学术论文 PDF 文本中提取信息，严格返回 JSON 对象，字段如下：
{
  "title": "论文标题",
  "authors": "作者列表，用逗号分隔",
  "year": 2024,
  "url": "论文官方链接（arxiv、doi、出版社页面等），没有则 null",
  "sourceCodeUrl": "源代码仓库链接（如 GitHub），没有则 null",
  "venue": "发表会议或期刊",
  "summary": "用中文概括论文核心贡献，2-3 句话"
}

要求：
- 只返回 JSON，不要 markdown 或其他说明
- year 为整数或 null
- 链接字段找不到时填 null

PDF 文本：
${pdfText}`;

  const content = await callDeepSeekJson([
    { role: 'system', content: '你是学术论文元数据提取助手，只输出合法 JSON。' },
    { role: 'user', content: prompt },
  ]);

  const parsed = parseJsonFromLLM(content);
  return {
    title: parsed.title || '',
    authors: parsed.authors || '',
    year: parsed.year ? parseInt(parsed.year, 10) : null,
    url: parsed.url || '',
    sourceCodeUrl: parsed.sourceCodeUrl || '',
    venue: parsed.venue || '',
    summary: parsed.summary || '',
  };
}

window.PaperAI = {
  getDeepSeekApiKey,
  saveDeepSeekSettings,
  loadDeepSeekSettingsIntoForm,
  streamDeepSeekChat,
  extractPaperMetadataFromPdf,
  explainKnowledgeTerms,
};
