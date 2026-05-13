import neo4j from 'neo4j-driver'

export class GraphDB {
  constructor(uri, user, password) {
    this.driver = neo4j.driver(uri, neo4j.auth.basic(user, password), { encrypted: false })
  }

  async close() { await this.driver.close() }
  async ping() {
    const s = this.driver.session()
    try { await s.run('RETURN 1') } finally { await s.close() }
  }

  async setupIndexes() {
    const s = this.driver.session()
    const cmds = [
      'CREATE FULLTEXT INDEX file_search IF NOT EXISTS FOR (f:File) ON EACH [f.path, f.name, f.summary, f.role]',
      'CREATE FULLTEXT INDEX symbol_search IF NOT EXISTS FOR (s:Symbol) ON EACH [s.name]',
      'CREATE FULLTEXT INDEX project_search IF NOT EXISTS FOR (p:Project) ON EACH [p.name, p.summary]',
      'CREATE INDEX project_name_idx IF NOT EXISTS FOR (p:Project) ON (p.name)',
      'CREATE INDEX file_project_idx IF NOT EXISTS FOR (f:File) ON (f.projectName)',
      'CREATE INDEX file_role_idx IF NOT EXISTS FOR (f:File) ON (f.role)',
      'CREATE INDEX module_project_idx IF NOT EXISTS FOR (m:Module) ON (m.projectName)',
    ]
    for (const cmd of cmds) {
      try { await s.run(cmd) } catch {}
    }
    await s.close()
  }

  // ── Projects ────────────────────────────────────────────────────────────────

  async upsertProject(name, path, summary = '') {
    const s = this.driver.session()
    try {
      await s.run(
        `MERGE (p:Project {name: $name})
         SET p.path = $path, p.summary = $summary, p.updatedAt = $ts`,
        { name, path, summary, ts: new Date().toISOString() }
      )
    } finally { await s.close() }
  }

  async getProject(name) {
    const s = this.driver.session()
    try {
      const r = await s.run('MATCH (p:Project {name:$name}) RETURN p', { name })
      return r.records[0]?.get('p').properties ?? null
    } finally { await s.close() }
  }

  async getAllProjects() {
    const s = this.driver.session()
    try {
      const r = await s.run(
        'MATCH (p:Project) RETURN p.name as name, p.path as path, p.updatedAt as updatedAt ORDER BY p.name'
      )
      return r.records.map(r => ({ name: r.get('name'), path: r.get('path'), updatedAt: r.get('updatedAt') }))
    } finally { await s.close() }
  }

  async deleteProject(name) {
    const s = this.driver.session()
    try {
      await s.run(
        `MATCH (p:Project {name:$name})
         OPTIONAL MATCH (p)-[:CONTAINS|HAS_MODULE*]->(n)
         DETACH DELETE p, n`,
        { name }
      )
    } finally { await s.close() }
  }

  // ── Files + rich graph ────────────────────────────────────────────────────

  async upsertFiles(projectName, files) {
    const s = this.driver.session()
    try {
      // 1. Clear old nodes for this project
      await s.run(
        `MATCH (p:Project {name:$name})
         OPTIONAL MATCH (p)-[:CONTAINS|HAS_MODULE*]->(n)
         DETACH DELETE n`,
        { name: projectName }
      )

      // 2. Create Module hierarchy from directory structure
      const modules = extractModules(files, projectName)
      if (modules.length) {
        await s.run(
          `UNWIND $modules AS m
           MATCH (p:Project {name: $projectName})
           CREATE (mod:Module { path: m.path, name: m.name, depth: m.depth, projectName: $projectName })
           WITH p, mod, m
           FOREACH (_ IN CASE WHEN m.parentPath IS NULL THEN [1] ELSE [] END |
             CREATE (p)-[:HAS_MODULE]->(mod)
           )`,
          { modules, projectName }
        )
        // Wire parent→child module edges
        await s.run(
          `MATCH (parent:Module {projectName:$p})
           MATCH (child:Module {projectName:$p})
           WHERE child.depth = parent.depth + 1
             AND child.path STARTS WITH (parent.path + '/')
             AND NOT (parent)-[:HAS_MODULE]->(child)
           CREATE (parent)-[:HAS_MODULE]->(child)`,
          { p: projectName }
        )
      }

      // 3. Insert Files in chunks of 100
      const CHUNK = 100
      for (let i = 0; i < files.length; i += CHUNK) {
        const chunk = files.slice(i, i + CHUNK).map(f => ({
          path:            f.path ?? '',
          name:            f.name ?? '',
          ext:             f.ext ?? '',
          size:            neo4j.int(f.size ?? 0),
          lineCount:       neo4j.int(f.lineCount ?? 0),
          summary:         f.summary ?? '',
          imports:         f.imports ?? [],
          externalImports: f.externalImports ?? [],
          definitions:     f.definitions ?? [],
          role:            f.role ?? 'other',
          isEntry:         f.isEntry ?? false,
          complexity:      neo4j.int(f.complexity ?? 0),
          projectName,
        }))

        await s.run(
          `UNWIND $files AS f
           MATCH (p:Project {name: $projectName})
           CREATE (file:File {
             path:f.path, name:f.name, ext:f.ext, size:f.size,
             lineCount:f.lineCount, hash:f.hash ?? '', summary:f.summary,
             imports:f.imports, externalImports:f.externalImports,
             definitions:f.definitions, role:f.role,
             isEntry:f.isEntry, complexity:f.complexity,
             projectName:f.projectName
           })
           CREATE (p)-[:CONTAINS]->(file)
           WITH file, f
           OPTIONAL MATCH (mod:Module {projectName:$projectName})
             WHERE f.path STARTS WITH (mod.path + '/')
               AND NOT f.path CONTAINS ('/' + mod.path + '/')
               OR (mod.depth = 1 AND NOT f.path CONTAINS '/')
           WITH file, mod ORDER BY mod.depth DESC LIMIT 1
           FOREACH (_ IN CASE WHEN mod IS NOT NULL THEN [1] ELSE [] END |
             CREATE (mod)-[:CONTAINS]->(file)
           )`,
          { files: chunk, projectName }
        )
      }

      // 4. Symbol nodes (functions & classes)
      const symbolFiles = files.filter(f => f.definitions?.length)
      for (let i = 0; i < symbolFiles.length; i += 50) {
        const chunk = symbolFiles.slice(i, i + 50).map(f => ({
          filePath: f.path,
          defs: (f.definitions ?? []).slice(0, 20),
        }))
        await s.run(
          `UNWIND $chunk AS item
           MATCH (f:File {path: item.filePath, projectName: $projectName})
           UNWIND item.defs AS defName
           CREATE (sym:Symbol { name: defName, projectName: $projectName })
           CREATE (f)-[:DEFINES]->(sym)`,
          { chunk, projectName }
        )
      }

      // 5. External Package nodes
      const pkgMap = {}
      for (const f of files) {
        for (const pkg of (f.externalImports ?? [])) {
          pkgMap[pkg] = (pkgMap[pkg] ?? 0) + 1
        }
      }
      const packages = Object.entries(pkgMap).map(([name, count]) => ({ name, count }))
      if (packages.length) {
        await s.run(
          `MATCH (p:Project {name:$projectName})
           UNWIND $packages AS pkg
           MERGE (pack:Package {name: pkg.name, projectName: $projectName})
           SET pack.usageCount = pkg.count
           MERGE (p)-[:USES_PACKAGE]->(pack)`,
          { packages, projectName }
        )
        // File → Package edges
        await s.run(
          `MATCH (f:File {projectName:$p})
           UNWIND f.externalImports AS pkgName
           MATCH (pack:Package {name:pkgName, projectName:$p})
           MERGE (f)-[:IMPORTS_PKG]->(pack)`,
          { p: projectName }
        )
      }

      // 6. Intra-project IMPORTS edges
      await s.run(
        `MATCH (p:Project {name:$name})-[:CONTAINS]->(f1:File)
         MATCH (p)-[:CONTAINS]->(f2:File)
         WHERE f1 <> f2
           AND ANY(imp IN f1.imports WHERE
             f2.path CONTAINS imp
             OR last(split(f2.path,'/')) STARTS WITH last(split(imp,'/'))
           )
         MERGE (f1)-[:IMPORTS]->(f2)`,
        { name: projectName }
      )

    } finally { await s.close() }
  }

  async getProjectFiles(projectName) {
    const s = this.driver.session()
    try {
      const r = await s.run(
        'MATCH (p:Project {name:$name})-[:CONTAINS]->(f:File) RETURN f ORDER BY f.path',
        { name: projectName }
      )
      return r.records.map(r => r.get('f').properties)
    } finally { await s.close() }
  }

  // ── Search ──────────────────────────────────────────────────────────────────

  async searchFiles(query, projectName = null, limit = 10) {
    const s = this.driver.session()
    try {
      const lim = neo4j.int(limit)
      const r = projectName
        ? await s.run(
            `CALL db.index.fulltext.queryNodes("file_search", $q) YIELD node, score
             WHERE node.projectName = $p
             RETURN node, score ORDER BY score DESC LIMIT $l`,
            { q: query, p: projectName, l: lim }
          )
        : await s.run(
            `CALL db.index.fulltext.queryNodes("file_search", $q) YIELD node, score
             RETURN node, score ORDER BY score DESC LIMIT $l`,
            { q: query, l: lim }
          )
      return r.records.map(r => ({ file: r.get('node').properties, score: r.get('score') }))
    } finally { await s.close() }
  }

  // ── Graph export ─────────────────────────────────────────────────────────────

  async getImportGraph(projectName) {
    const s = this.driver.session()
    try {
      const edges = await s.run(
        `MATCH (:Project {name:$n})-[:CONTAINS]->(f1:File)-[:IMPORTS]->(f2:File)
         RETURN f1.path as source, f2.path as target`,
        { n: projectName }
      )
      const nodes = await s.run(
        `MATCH (:Project {name:$n})-[:CONTAINS]->(f:File)
         RETURN f.path as path, f.ext as ext, f.lineCount as lines,
                f.role as role, f.isEntry as isEntry, f.complexity as complexity`,
        { n: projectName }
      )
      const packages = await s.run(
        `MATCH (:Project {name:$n})-[:USES_PACKAGE]->(pkg:Package)
         RETURN pkg.name as name, pkg.usageCount as count ORDER BY pkg.usageCount DESC LIMIT 30`,
        { n: projectName }
      )
      return {
        nodes: nodes.records.map(r => ({
          path: r.get('path'), ext: r.get('ext'),
          lines: r.get('lines'), role: r.get('role'),
          isEntry: r.get('isEntry'), complexity: r.get('complexity'),
        })),
        edges: edges.records.map(r => ({ source: r.get('source'), target: r.get('target') })),
        packages: packages.records.map(r => ({ name: r.get('name'), count: r.get('count') })),
      }
    } finally { await s.close() }
  }
  // ── Incremental indexing ──────────────────────────────────────────────────

  async getStoredHashes(projectName) {
    const s = this.driver.session()
    try {
      const r = await s.run(
        'MATCH (:Project {name:$name})-[:CONTAINS]->(f:File) RETURN f.path as path, f.hash as hash',
        { name: projectName }
      )
      const map = {}
      for (const rec of r.records) map[rec.get('path')] = rec.get('hash')
      return map
    } finally { await s.close() }
  }

  async removeFiles(projectName, paths) {
    if (!paths.length) return
    const s = this.driver.session()
    try {
      await s.run(
        `UNWIND $paths AS p
         MATCH (f:File {path: p, projectName: $projectName})
         DETACH DELETE f`,
        { paths, projectName }
      )
    } finally { await s.close() }
  }

  async patchFiles(projectName, files) {
    if (!files.length) return
    const s = this.driver.session()
    try {
      const CHUNK = 100
      for (let i = 0; i < files.length; i += CHUNK) {
        const chunk = files.slice(i, i + CHUNK).map(f => ({
          path:            f.path ?? '',
          name:            f.name ?? '',
          ext:             f.ext ?? '',
          size:            neo4j.int(f.size ?? 0),
          lineCount:       neo4j.int(f.lineCount ?? 0),
          hash:            f.hash ?? '',
          summary:         f.summary ?? '',
          imports:         f.imports ?? [],
          externalImports: f.externalImports ?? [],
          definitions:     f.definitions ?? [],
          role:            f.role ?? 'other',
          isEntry:         f.isEntry ?? false,
          complexity:      neo4j.int(f.complexity ?? 0),
          projectName,
        }))
        await s.run(
          `UNWIND $files AS f
           MATCH (p:Project {name: $projectName})
           MERGE (file:File {path: f.path, projectName: $projectName})
           SET file.name=f.name, file.ext=f.ext, file.size=f.size,
               file.lineCount=f.lineCount, file.hash=f.hash,
               file.summary=f.summary, file.imports=f.imports,
               file.externalImports=f.externalImports,
               file.definitions=f.definitions, file.role=f.role,
               file.isEntry=f.isEntry, file.complexity=f.complexity
           MERGE (p)-[:CONTAINS]->(file)`,
          { files: chunk, projectName }
        )
      }
      const paths = files.map(f => f.path)
      await s.run(
        `MATCH (p:Project {name:$name})-[:CONTAINS]->(f1:File)
         WHERE f1.path IN $paths
         MATCH (p)-[:CONTAINS]->(f2:File)
         WHERE f1 <> f2
           AND ANY(imp IN f1.imports WHERE
             f2.path CONTAINS imp
             OR last(split(f2.path,'/')) STARTS WITH last(split(imp,'/'))
           )
         MERGE (f1)-[:IMPORTS]->(f2)`,
        { name: projectName, paths }
      )
    } finally { await s.close() }
  }

}

// ── Module hierarchy extraction ───────────────────────────────────────────────

function extractModules(files, projectName) {
  const dirs = new Set()
  for (const f of files) {
    const parts = f.path.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      dirs.add(parts.slice(0, depth).join('/'))
    }
  }
  return [...dirs].map(p => {
    const parts = p.split('/')
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : null
    return { path: p, name: parts[parts.length - 1], depth: parts.length, parentPath }
  })
}
