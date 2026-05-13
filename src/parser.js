import { createHash } from 'crypto'

function hashContent(content) {
  return createHash('md5').update(content).digest('hex').slice(0, 8)
}

export function extractFileMetadata(file) {
  const lines = file.content.split('\n')
  const role = detectRole(file.path, file.content)
  const isEntry = detectEntry(file.path)
  const complexity = calcComplexity(file.content, file.ext)

  return {
    ...file,
    hash: hashContent(file.content),
    imports: extractImports(file.ext, file.content),
    externalImports: extractExternalImports(file.ext, file.content),
    definitions: extractDefinitions(file.ext, file.content).slice(0, 30),
    lineCount: lines.length,
    role,
    isEntry,
    complexity,
  }
}

// ── Role detection ────────────────────────────────────────────────────────────

const ROLE_PATTERNS = [
  [/\.(test|spec)\.|__tests__|\/tests?\//,          'test'],
  [/controller|handler|route|router/,               'controller'],
  [/service|use.?case|usecase/,                     'service'],
  [/model|entity|schema|dao|repository/,            'model'],
  [/middleware|interceptor|guard|filter/,            'middleware'],
  [/util|helper|lib|common|shared/,                 'util'],
  [/config|settings|env|constants|\.env/,           'config'],
  [/component|widget|view|page|screen/,             'component'],
  [/store|reducer|action|slice|context/,            'store'],
  [/hook|use[A-Z]/,                                 'hook'],
  [/migration|seed|fixture/,                        'migration'],
  [/type|interface|dto|struct/,                     'type'],
  [/index|main|app|server|entry|start|boot|init/,   'entry'],
]

function detectRole(filePath, content) {
  const lower = filePath.toLowerCase()
  for (const [pattern, role] of ROLE_PATTERNS) {
    if (pattern.test(lower)) return role
  }
  return 'other'
}

function detectEntry(filePath) {
  const name = filePath.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase()
  return ['index','main','app','server','cli','entry','start','boot'].includes(name)
}

function calcComplexity(content, ext) {
  const lines = content.split('\n').length
  let branches = 0
  const keywords = ['if ', 'else ', 'for ', 'while ', 'switch ', 'catch ', '?.', '??']
  for (const kw of keywords) {
    branches += (content.split(kw).length - 1)
  }
  return Math.min(10, Math.round((lines / 50) + (branches / 10)))
}

// ── Import extraction ─────────────────────────────────────────────────────────

export function extractImports(ext, content) {
  const all = getAllImports(ext, content)
  return all.filter(i => i.startsWith('.') || i.startsWith('/'))
}

export function extractExternalImports(ext, content) {
  const all = getAllImports(ext, content)
  return [...new Set(
    all
      .filter(i => !i.startsWith('.') && !i.startsWith('/'))
      .map(i => i.split('/')[0].replace(/^@[^/]+\/[^/]+.*/, m => m.split('/').slice(0,2).join('/')))
  )]
}

function getAllImports(ext, content) {
  switch (ext) {
    case '.py':    return pyImports(content)
    case '.go':    return goImports(content)
    case '.rb':    return rubyImports(content)
    case '.rs':    return rustImports(content)
    case '.java': case '.kt': case '.scala': return jvmImports(content)
    case '.js': case '.ts': case '.jsx':
    case '.tsx': case '.vue': case '.svelte':
      return jsImports(content)
    default: return []
  }
}

// ── Definition extraction ─────────────────────────────────────────────────────

function extractDefinitions(ext, content) {
  const defs = []
  if (ext === '.py') {
    for (const m of content.matchAll(/^(?:async\s+)?(?:def|class)\s+(\w+)/gm))
      defs.push(m[0].replace(/\s+/g, ' ').slice(0, 50))
  } else if (['.js', '.ts', '.jsx', '.tsx'].includes(ext)) {
    for (const m of content.matchAll(
      /(?:export\s+)?(?:async\s+)?(?:function\s+|class\s+)(\w+)|(?:export\s+)?(?:const|let)\s+(\w+)\s*=/g
    )) defs.push(m[1] || m[2])
  } else if (ext === '.go') {
    for (const m of content.matchAll(/^func\s+(?:\(\w+\s+\*?\w+\)\s+)?(\w+)/gm))
      defs.push(`func ${m[1]}`)
  } else if (ext === '.rs') {
    for (const m of content.matchAll(/^(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+(\w+)/gm))
      defs.push(m[0].replace(/\s+/g, ' ').slice(0, 50))
  }
  return uniq(defs.filter(Boolean))
}

// ── Language parsers ──────────────────────────────────────────────────────────

function pyImports(c) {
  return uniq([...c.matchAll(/^(?:import|from)\s+([\w./]+)/gm)].map(m => m[1]))
}
function jsImports(c) {
  const s = new Set()
  const pats = [
    /(?:import|export).*?from\s+['"]([^'"]+)['"]/g,
    /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of pats) for (const m of c.matchAll(re)) s.add(m[1])
  return [...s]
}
function goImports(c) {
  const s = new Set()
  const block = c.match(/import\s*\(([\s\S]*?)\)/)
  if (block) for (const m of block[1].matchAll(/['"]([^'"]+)['"]/g)) s.add(m[1])
  for (const m of c.matchAll(/^import\s+['"]([^'"]+)['"]/gm)) s.add(m[1])
  return [...s]
}
function rubyImports(c) {
  return uniq([...c.matchAll(/require(?:_relative)?\s+['"]([^'"]+)['"]/g)].map(m => m[1]))
}
function rustImports(c) {
  return uniq([...c.matchAll(/^use\s+([\w:]+)/gm)].map(m => m[1]))
}
function jvmImports(c) {
  return uniq([...c.matchAll(/^import\s+([\w.]+)/gm)].map(m => m[1]))
}

function uniq(arr) { return [...new Set(arr)] }
