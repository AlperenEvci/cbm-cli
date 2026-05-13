import { readdirSync, statSync, readFileSync, existsSync } from 'fs'
import { join, relative, extname, basename } from 'path'
import ignore from 'ignore'

const SKIP_DIRS = new Set([
  '.git', '__pycache__', 'node_modules', '.venv', 'venv', 'env',
  'dist', 'build', '.next', '.nuxt', 'coverage', '.pytest_cache',
  '.mypy_cache', 'target', 'vendor', '.idea', '.vscode', '.turbo',
  'out', 'tmp', 'temp', 'logs', '.cargo', '.gradle', '.cache',
  'public', 'static', 'assets', 'media', 'images', 'fonts',
])

// Exact filenames to always skip
const SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
  'Gemfile.lock', 'poetry.lock', 'Cargo.lock', 'composer.lock',
  'bun.lockb', 'shrinkwrap.json', '.DS_Store', 'Thumbs.db',
])

// Filename patterns to skip (regex tested against basename)
const SKIP_PATTERNS = [
  /^\.env(\.|$)/,        // .env  .env.local  .env.production  etc.
  /\.min\.(js|css)$/,    // minified files
  /\.bundle\.js$/,       // webpack bundles
  /\.chunk\.js$/,        // code-split chunks
  /\.(map)$/,            // source maps
  /\.d\.ts$/,            // TypeScript declaration files
  /\.pb\.go$/,           // protobuf generated
  /\.pb\.swift$/,
  /_pb2\.py$/,           // Python protobuf generated
  /\.generated\./,       // generic generated
  /\.g\.dart$/,
]

const CODE_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.tsx', '.jsx', '.go', '.rs', '.java',
  '.rb', '.cpp', '.c', '.h', '.cs', '.swift', '.kt', '.php',
  '.vue', '.svelte', '.sh', '.bash', '.zsh', '.yaml', '.yml',
  '.toml', '.md', '.graphql', '.sql', '.proto',
  '.tf', '.hcl', '.ex', '.exs', '.clj', '.scala', '.lua',
  // .json only for small config files — large ones (lock files) caught by SKIP_FILES
  '.json',
])

const MAX_FILE_SIZE = 200_000   // 200KB — tighter than before

function loadGitignore(root) {
  const ig = ignore()
  const path = join(root, '.gitignore')
  if (existsSync(path)) ig.add(readFileSync(path, 'utf8'))
  // Also load .cbmignore for cbm-specific ignores
  const cbmIgnore = join(root, '.cbmignore')
  if (existsSync(cbmIgnore)) ig.add(readFileSync(cbmIgnore, 'utf8'))
  return ig
}

function shouldSkipFile(name) {
  if (SKIP_FILES.has(name)) return true
  for (const pattern of SKIP_PATTERNS) {
    if (pattern.test(name)) return true
  }
  return false
}

function walk(dir, root, ig, results = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) }
  catch { return results }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    const relPath = relative(root, fullPath).replace(/\\/g, '/')

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      if (ig.ignores(relPath + '/')) continue
      walk(fullPath, root, ig, results)
    } else if (entry.isFile()) {
      if (shouldSkipFile(entry.name)) continue

      const ext = extname(entry.name)
      if (!CODE_EXTENSIONS.has(ext)) continue
      if (ig.ignores(relPath)) continue

      try {
        const { size } = statSync(fullPath)
        if (size > MAX_FILE_SIZE) continue
        const content = readFileSync(fullPath, 'utf8')
        results.push({ path: relPath, absPath: fullPath, name: entry.name, ext, size, content })
      } catch { /* unreadable, skip */ }
    }
  }
  return results
}

export function scanDirectory(root) {
  const ig = loadGitignore(root)
  return walk(root, root, ig).sort((a, b) => a.path.localeCompare(b.path))
}
