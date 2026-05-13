import OpenAI from 'openai'

function makeClient(config) {
  return new OpenAI({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: config.openrouterApiKey,
    defaultHeaders: {
      'HTTP-Referer': 'https://github.com/cbm-memory',
      'X-Title': 'cbm - codebase memory',
    },
  })
}

async function pMap(items, fn, concurrency = 4) {
  const results = new Array(items.length)
  let idx = 0
  async function worker() {
    while (idx < items.length) {
      const i = idx++
      results[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results
}

export async function summarizeFiles(files, config, projectName, onProgress) {
  const client = makeClient(config)
  const concurrency = config.concurrency ?? 4
  const batches = createBatches(files, 12, 60_000)
  const summaryMap = {}
  let done = 0

  await pMap(batches, async (batch) => {
    const result = await summarizeBatch(client, config.defaultModel, batch, projectName)
    Object.assign(summaryMap, result)
    onProgress?.(++done, batches.length)
  }, concurrency)

  return files.map(f => ({ ...f, summary: summaryMap[f.path] ?? '' }))
}

export async function generateProjectSummary(files, config, projectName) {
  const client = makeClient(config)

  const index = files.slice(0, 150).map(f => {
    const s = (f.summary ?? '').replace(/\n/g, ' ').slice(0, 100)
    return `  [${f.role ?? 'file'}] ${f.path} (${f.lineCount ?? 0}L) — ${s}`
  }).join('\n')

  const response = await client.chat.completions.create({
    model: config.defaultModel,
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: `You are analyzing a software project called "${projectName}".

File index (with roles):
${index}

Write a concise technical context document:

## Project Overview
2-3 sentences: what it does, purpose, who uses it.

## Tech Stack
Languages, frameworks, key libraries.

## Architecture
Modules, layers, key patterns. How data flows.

## Entry Points
Main files, CLI commands, API routes.

## Key Conventions
Naming, patterns, important gotchas.

Be technical and precise. This will be injected into AI coding assistant context windows.`,
    }],
  })
  return response.choices[0].message.content
}

function createBatches(files, maxFiles, maxChars) {
  const batches = []
  let current = [], chars = 0
  for (const f of files) {
    const len = (f.content ?? '').length
    if (current.length && (current.length >= maxFiles || chars + len > maxChars)) {
      batches.push(current); current = []; chars = 0
    }
    current.push(f); chars += len
  }
  if (current.length) batches.push(current)
  return batches
}

async function summarizeBatch(client, model, batch, projectName) {
  const parts = batch.map(f =>
    `### ${f.path} [${f.role ?? 'file'}]\n\`\`\`\n${(f.content ?? '').slice(0, 3500)}\n\`\`\``
  ).join('\n\n')

  const prompt = `Analyze these files from the "${projectName}" project.
For EACH file, write a 1-2 sentence summary: what it does and its role.

${parts}

Respond ONLY with a JSON object: {"path": "summary", ...}
No markdown, no explanation — raw JSON only.`

  try {
    const res = await client.chat.completions.create({
      model, max_tokens: 1500,
      messages: [{ role: 'user', content: prompt }],
    })
    let text = res.choices[0].message.content.trim()
    if (text.startsWith('```')) text = text.split('\n').slice(1, -1).join('\n')
    return JSON.parse(text.trim())
  } catch (e) {
    return Object.fromEntries(batch.map(f => [f.path, `[error: ${e.message}]`]))
  }
}
