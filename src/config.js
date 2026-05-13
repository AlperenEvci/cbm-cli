import { homedir } from 'os'
import { join } from 'path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'

const CONFIG_DIR = join(homedir(), '.cbm')
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')

const DEFAULTS = {
  openrouterApiKey: '',
  defaultModel: 'anthropic/claude-sonnet-4-5',
  neo4jUri: 'bolt://localhost:7687',
  neo4jUser: 'neo4j',
  neo4jPassword: 'cbmpassword',
}

export function loadConfig() {
  if (existsSync(CONFIG_FILE)) {
    try {
      return { ...DEFAULTS, ...JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) }
    } catch {
      return { ...DEFAULTS }
    }
  }
  return { ...DEFAULTS }
}

export function saveConfig(config) {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8')
}
