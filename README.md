# cbm — codebase memory

Index your projects once. Get AI-ready context whenever you need it.

```bash
npm install -g cbm-memory
```

## Quick start

```bash
# 1. Start Neo4j
docker compose up -d         # or use Neo4j Desktop

# 2. Configure (first time only)
cbm init                     # asks for OpenRouter key, model, Neo4j password

# 3. Index a project
cbm index ~/projects/my-api

# 4. Use it
cbm summary                  # AI-generated project overview
cbm query "authentication"   # search across summaries
cbm export                   # → CONTEXT.md  (paste into AI chat)
cbm export --format json     # → context.json (agent context)
```

## Commands

| Command | Description |
|---------|-------------|
| `cbm init` | Configure OpenRouter key, model, Neo4j |
| `cbm index <path>` | Scan + parse + summarize → store in Neo4j |
| `cbm summary` | Show project overview |
| `cbm query "..."` | Full-text search across file summaries |
| `cbm export` | Export CONTEXT.md |
| `cbm export -f json` | Export context.json (agent-ready) |
| `cbm ls` | List indexed projects |
| `cbm rm <project>` | Remove a project |

## Options

```bash
cbm index . --name my-api                   # custom project name
cbm index . --model google/gemini-2.5-pro   # override model
cbm index . --no-summary                    # skip LLM (parse only, instant)
cbm query "auth" --project my-api           # scope to one project
cbm export --output ./docs/ctx.md           # custom output path
```

## OpenRouter models

Any model works. Recommended:

```
anthropic/claude-sonnet-4-5       # best quality
google/gemini-2.5-pro             # large context
meta-llama/llama-3.3-70b-instruct # free tier
deepseek/deepseek-r1              # great for code
```

## Config

Stored at `~/.cbm/config.json`:

```json
{
  "openrouterApiKey": "sk-or-...",
  "defaultModel": "anthropic/claude-sonnet-4-5",
  "neo4jUri": "bolt://localhost:7687",
  "neo4jUser": "neo4j",
  "neo4jPassword": "cbmpassword"
}
```

## Neo4j browser

Explore the graph at **http://localhost:7474**

```cypher
// See all projects
MATCH (p:Project) RETURN p

// Dependency graph for a project
MATCH (:Project {name:"my-api"})-[:CONTAINS]->(f:File)-[:IMPORTS]->(dep:File)
RETURN f.path, dep.path

// Most imported files
MATCH ()-[:IMPORTS]->(f:File)
RETURN f.path, count(*) as imports ORDER BY imports DESC LIMIT 20
```

## Publishing to npm

```bash
npm login
npm publish --access public
```
