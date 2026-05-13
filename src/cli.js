#!/usr/bin/env node

import { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import { input, password, select, confirm } from '@inquirer/prompts'
import { resolve, basename, join } from 'path'
import { homedir } from 'os'

function expandPath(p) {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

import { loadConfig, saveConfig } from './config.js'
import { scanDirectory } from './scanner.js'
import { extractFileMetadata } from './parser.js'
import { summarizeFiles, generateProjectSummary } from './summarizer.js'
import { GraphDB } from './graph.js'
import { exportMarkdown, exportJson } from './exporter.js'

const program = new Command()

program
  .name('cbm')
  .description('cbm — codebase memory\nIndex once, reference forever.')
  .version('0.1.0')

// ── Helpers ───────────────────────────────────────────────────────────────────

async function getDb(config) {
  const db = new GraphDB(config.neo4jUri, config.neo4jUser, config.neo4jPassword)
  try {
    await db.ping()
    return db
  } catch (e) {
    console.error(chalk.red('\n  ✗ Cannot connect to Neo4j:'), e.message)
    console.error(chalk.dim('    Start it with:'), 'docker compose up -d\n')
    process.exit(1)
  }
}

async function pickProject(db, given) {
  if (given) return given
  const projects = await db.getAllProjects()
  if (!projects.length) {
    console.log(chalk.yellow('\n  No projects indexed yet. Run:'), 'cbm index <path>\n')
    process.exit(0)
  }
  if (projects.length === 1) return projects[0].name
  return select({
    message: 'Select project',
    choices: projects.map(p => ({ name: `${p.name}  ${chalk.dim(p.path ?? '')}`, value: p.name })),
  })
}

// ── cbm init ──────────────────────────────────────────────────────────────────

program
  .command('init')
  .description('Configure OpenRouter API key and default model')
  .action(async () => {
    const config = loadConfig()
    const hasKey = config.openrouterApiKey?.length > 0

    console.log(chalk.cyan.bold('\n  cbm init\n'))

    const keyAnswer = await password({
      message: hasKey
        ? `OpenRouter API key ${chalk.dim('(Enter to keep existing)')}`
        : `OpenRouter API key  ${chalk.dim('→  openrouter.ai/keys')}`,
    })
    if (keyAnswer) config.openrouterApiKey = keyAnswer

    config.defaultModel = await input({
      message: 'Default model',
      default: config.defaultModel,
    })

    saveConfig(config)
    console.log(chalk.green('\n  ✓ Config saved') + chalk.dim(' → ~/.cbm/config.json\n'))
  })

// ── cbm index ─────────────────────────────────────────────────────────────────

program
  .command('index [path]')
  .description('Scan, parse, summarize and index a codebase into Neo4j')
  .option('-n, --name <name>', 'Project name (default: directory name)')
  .option('-m, --model <model>', 'Override default model for this run')
  .option('--no-summary', 'Skip LLM summarization (graph + parse only, much faster)')
  .option('--full', 'Force full re-index (ignore snapshot)')
  .action(async (pathArg = '.', opts) => {
    const config = loadConfig()
    if (opts.model) config.defaultModel = opts.model

    const root = resolve(expandPath(pathArg))
    const projectName = opts.name || basename(root)

    console.log(chalk.cyan.bold(`\n  Indexing ${chalk.white(projectName)}`))
    console.log(chalk.dim(`  ${root}\n`))

    // 1. Scan + parse
    let spinner = ora('Scanning files...').start()
    const rawFiles = scanDirectory(root)
    let files = rawFiles.map(extractFileMetadata)
    spinner.succeed(`${rawFiles.length} files found`)

    // 2. Diff against stored snapshot
    const db = await getDb(config)
    const isFirstRun = !(await db.getProject(projectName))

    let toProcess = files      // files that need LLM summarization
    let unchanged = []

    if (!opts.full && !isFirstRun) {
      spinner = ora('Comparing with snapshot...').start()
      const storedHashes = await db.getStoredHashes(projectName)
      const currentPaths = new Set(files.map(f => f.path))
      const storedPaths  = new Set(Object.keys(storedHashes))

      const added    = files.filter(f => !storedPaths.has(f.path))
      const modified = files.filter(f => storedPaths.has(f.path) && storedHashes[f.path] !== f.hash)
      const removed  = [...storedPaths].filter(p => !currentPaths.has(p))
      unchanged      = files.filter(f => storedPaths.has(f.path) && storedHashes[f.path] === f.hash)
      toProcess      = [...added, ...modified]

      spinner.succeed(
        chalk.green(`+${added.length} new`) + '  ' +
        chalk.yellow(`~${modified.length} changed`) + '  ' +
        chalk.dim(`-${removed.length} removed`) + '  ' +
        chalk.dim(`${unchanged.length} unchanged`)
      )

      if (removed.length) await db.removeFiles(projectName, removed)

      if (!toProcess.length) {
        console.log(chalk.green('\n  Nothing to update. Snapshot is current.\n'))
        await db.close()
        return
      }
    } else {
      spinner = ora('Parsing imports and definitions...').start()
      spinner.succeed('Dependencies mapped')
    }

    // 3. Summarize only changed/new files
    let projectSummary = ''
    if (!opts.summary) {
      console.log(chalk.dim('  Skipping LLM summarization'))
    } else if (!config.openrouterApiKey) {
      console.log(chalk.yellow('  No API key — skipping summaries. Run cbm init.'))
    } else {
      const label = isFirstRun || opts.full ? 'files' : 'changed files'
      console.log(`  Summarizing ${chalk.bold(toProcess.length)} ${label} with ${chalk.bold(config.defaultModel)}...\n`)
      spinner = ora('Starting...').start()

      toProcess = await summarizeFiles(toProcess, config, projectName, (done, total) => {
        spinner.text = chalk.dim(`Batch ${done}/${total}`)
      })
      spinner.succeed(`${toProcess.length} files summarized`)

      if (isFirstRun || opts.full || !unchanged.length) {
        spinner = ora('Generating project overview...').start()
        projectSummary = await generateProjectSummary([...toProcess, ...unchanged], config, projectName)
        spinner.succeed('Project overview ready')
      }
    }

    // 4. Write to Neo4j
    spinner = ora('Writing to Neo4j...').start()
    if (isFirstRun || opts.full) {
      await db.upsertProject(projectName, root, projectSummary)
      await db.upsertFiles(projectName, [...toProcess, ...unchanged])
    } else {
      if (projectSummary) await db.upsertProject(projectName, root, projectSummary)
      await db.patchFiles(projectName, toProcess)
    }
    await db.setupIndexes()
    await db.close()

    const total = toProcess.length + unchanged.length
    spinner.succeed(`${total} files in graph  (${toProcess.length} updated)  → ${chalk.cyan(projectName)}`)

    console.log(chalk.dim('\n  Next steps:'))
    console.log(chalk.dim('    cbm summary            show project overview'))
    console.log(chalk.dim('    cbm export             export CONTEXT.md'))
    console.log(chalk.dim('    cbm query "auth flow"  search\n'))
  })

// ── cbm summary ───────────────────────────────────────────────────────────────

program
  .command('summary')
  .description('Show the AI-generated project overview')
  .option('-p, --project <name>', 'Project name')
  .action(async (opts) => {
    const config = loadConfig()
    const db = await getDb(config)
    const projectName = await pickProject(db, opts.project)

    const proj = await db.getProject(projectName)
    const files = await db.getProjectFiles(projectName)
    await db.close()

    console.log(chalk.cyan.bold(`\n  ${projectName}`) + chalk.dim(`  (${files.length} files)\n`))

    if (proj?.summary) {
      console.log(proj.summary)
    } else {
      console.log(chalk.yellow('No summary yet.'))
      console.log(chalk.dim('Re-run:'), `cbm index --name ${projectName}`)
    }
    console.log()
  })

// ── cbm query ─────────────────────────────────────────────────────────────────

program
  .command('query <text>')
  .description('Full-text search across file summaries and paths')
  .option('-p, --project <name>', 'Limit to one project')
  .option('-l, --limit <n>', 'Max results', '10')
  .option('--json', 'Output as JSON (for Claude Code / agents)')
  .action(async (text, opts) => {
    const config = loadConfig()
    const db = await getDb(config)
    const results = await db.searchFiles(text, opts.project ?? null, parseInt(opts.limit))
    await db.close()

    if (opts.json) {
      process.stdout.write(JSON.stringify({
        query: text,
        results: results.map(({ file: f, score }) => ({
          path: f.path,
          project: f.projectName,
          role: f.role ?? 'unknown',
          lineCount: Number(f.lineCount ?? 0),
          complexity: Number(f.complexity ?? 0),
          summary: f.summary ?? '',
          score: Math.round(score * 100) / 100,
        }))
      }, null, 2))
      return
    }

    if (!results.length) {
      console.log(chalk.yellow(`\n  No results for "${text}"\n`))
      return
    }

    console.log(chalk.cyan.bold(`\n  Results: ${text}\n`))
    for (const { file: f, score } of results) {
      const roleTag = f.role ? chalk.dim(`[${f.role}]`) : ''
      console.log(
        chalk.dim(score.toFixed(2)) + '  ' +
        chalk.cyan(f.path) + '  ' + roleTag +
        chalk.dim(`  {${f.projectName}}`)
      )
      if (f.summary) console.log(chalk.dim('        ') + f.summary.slice(0, 110))
      console.log()
    }
  })

// ── cbm export ────────────────────────────────────────────────────────────────

program
  .command('export')
  .description('Export context to CONTEXT.md or context.json')
  .option('-p, --project <name>')
  .option('-f, --format <fmt>', 'md or json', 'md')
  .option('-o, --output <path>', 'Output file path')
  .action(async (opts) => {
    const config = loadConfig()
    const db = await getDb(config)
    const projectName = await pickProject(db, opts.project)

    const spinner = ora('Loading...').start()
    const proj = await db.getProject(projectName)
    const files = await db.getProjectFiles(projectName)
    const graph = await db.getImportGraph(projectName)
    await db.close()
    spinner.succeed('Loaded')

    const outPath = opts.output || (opts.format === 'json' ? 'context.json' : 'CONTEXT.md')

    if (opts.format === 'json') exportJson(proj, files, graph, outPath)
    else exportMarkdown(proj, files, graph, outPath)

    console.log(chalk.green(`\n  ✓ Exported ${files.length} files → ${chalk.bold(outPath)}\n`))
  })

// ── cbm ls ────────────────────────────────────────────────────────────────────

program
  .command('ls')
  .description('List all indexed projects')
  .action(async () => {
    const config = loadConfig()
    const db = await getDb(config)
    const projects = await db.getAllProjects()
    await db.close()

    if (!projects.length) {
      console.log(chalk.yellow('\n  No projects yet.'), ' Run: cbm index <path>\n')
      return
    }

    console.log(chalk.cyan.bold('\n  Indexed projects\n'))
    for (const p of projects) {
      const updated = (p.updatedAt ?? '').slice(0, 10)
      console.log(
        '  ' + chalk.bold(p.name.padEnd(28)) +
        chalk.dim((p.path ?? '').slice(0, 50).padEnd(52)) +
        chalk.dim(updated)
      )
    }
    console.log()
  })

// ── cbm rm ────────────────────────────────────────────────────────────────────

program
  .command('rm <project>')
  .description('Remove a project from the graph database')
  .option('-y, --yes', 'Skip confirmation')
  .action(async (projectName, opts) => {
    if (!opts.yes) {
      const ok = await confirm({ message: `Delete "${projectName}" and all its nodes?`, default: false })
      if (!ok) { console.log(chalk.dim('Cancelled.')); return }
    }
    const config = loadConfig()
    const db = await getDb(config)
    await db.deleteProject(projectName)
    await db.close()
    console.log(chalk.green(`\n  ✓ Deleted "${projectName}"\n`))
  })


// ── cbm neo4j ─────────────────────────────────────────────────────────────────

program
  .command('neo4j')
  .description('Set Neo4j connection (URI + password)')
  .action(async () => {
    const config = loadConfig()
    console.log(chalk.cyan.bold("\n  Neo4j connection\n"))

    config.neo4jUri = await input({ message: 'URI', default: config.neo4jUri })

    const passAnswer = await password({
      message: 'Password (Enter to keep)',
    })
    if (passAnswer) config.neo4jPassword = passAnswer

    saveConfig(config)

    const spinner = ora('Testing connection...').start()
    try {
      const db = new GraphDB(config.neo4jUri, config.neo4jUser, config.neo4jPassword)
      await db.ping()
      await db.setupIndexes()
      await db.close()
      spinner.succeed('Connected.')
    } catch (e) {
      spinner.fail('Failed: ' + e.message)
    }
    console.log()
  })

// ── cbm claude-setup ──────────────────────────────────────────────────────────

program
  .command('claude-setup')
  .description('Install cbm skills into the current project for Claude Code')
  .option('-p, --project <name>', 'Project name (default: current dir name)')
  .action(async (opts) => {
    const { mkdirSync, writeFileSync, existsSync, readFileSync } = await import('fs')
    const { join, basename } = await import('path')

    const cwd = process.cwd()
    const projectName = opts.project ?? basename(cwd)
    const commandsDir = join(cwd, '.claude', 'commands')
    const claudeMd = join(cwd, 'CLAUDE.md')

    mkdirSync(commandsDir, { recursive: true })

    // 1. cbm-search slash command
    const searchCmd = `Search codebase memory for files related to: $ARGUMENTS

Run the following and use results to guide your work:
\`\`\`
cbm query "$ARGUMENTS" --project ${projectName} --json --limit 15
\`\`\`

The JSON output contains ranked files with path, role, summary, and complexity score.
Read the most relevant files before proceeding with implementation.
Prioritize files with role: controller, service, or entry — they usually contain the core logic.`

    writeFileSync(join(commandsDir, 'cbm-search.md'), searchCmd)

    // 2. cbm-context slash command
    const contextCmd = `Load full codebase context for project: ${projectName}

\`\`\`
cbm export --project ${projectName} --format json --output .cbm-context.json
\`\`\`

Read .cbm-context.json and use the agentContext field as your understanding of this codebase.
The file index shows every file with its role, line count, and summary.
Use this before starting any large refactor or feature implementation.`

    writeFileSync(join(commandsDir, 'cbm-context.md'), contextCmd)

    // 3. cbm-graph slash command  
    const graphCmd = `Show dependency graph for: $ARGUMENTS

\`\`\`
cbm query "$ARGUMENTS" --project ${projectName} --json --limit 20
\`\`\`

Map out which files import which. Focus on:
- Files with high complexity scores (risky to change)
- Entry point files (isEntry: true)  
- Service/controller files most relevant to the task
Summarize the dependency chain before making changes.`

    writeFileSync(join(commandsDir, 'cbm-graph.md'), graphCmd)

    // 4. Append to CLAUDE.md
    const claudeMdEntry = `
## Codebase memory (cbm)

This project is indexed in cbm (Neo4j graph). Use these slash commands:

- \`/project:cbm-search <query>\` — semantic search across file summaries
- \`/project:cbm-context\` — load full project context before large tasks  
- \`/project:cbm-graph <query>\` — explore dependency chains

**Always run \`/project:cbm-search\` before editing unfamiliar parts of the codebase.**
Project name in cbm: \`${projectName}\`
`

    if (existsSync(claudeMd)) {
      const existing = readFileSync(claudeMd, 'utf8')
      if (!existing.includes('cbm')) {
        writeFileSync(claudeMd, existing + claudeMdEntry)
        console.log(chalk.dim('  Updated CLAUDE.md'))
      } else {
        console.log(chalk.dim('  CLAUDE.md already has cbm entry'))
      }
    } else {
      writeFileSync(claudeMd, `# ${projectName}\n` + claudeMdEntry)
      console.log(chalk.dim('  Created CLAUDE.md'))
    }

    console.log(chalk.green('\n  Claude Code skills installed:\n'))
    console.log('  ' + chalk.cyan('/project:cbm-search') + chalk.dim(' <query>   → semantic file search'))
    console.log('  ' + chalk.cyan('/project:cbm-context') + chalk.dim('           → load full project context'))
    console.log('  ' + chalk.cyan('/project:cbm-graph') + chalk.dim(' <query>    → dependency chain'))
    console.log(chalk.dim('\n  Files created in .claude/commands/\n'))
  })

program.parse()
