import fs from "node:fs/promises"
import path from "node:path"

const images = new Set([".png", ".webp", ".jpg", ".jpeg", ".gif", ".svg"])
const documents = new Set([".html", ".htm", ".pdf"])

export const deliveryOptions = {
  deliverArtifacts: {
    type: "boolean",
    description: "For clients on the Dia host: return this turn's verified artifact file paths and available previews. In DSH call present with the originals and display preview paths inline.",
  },
  waitOnly: {
    type: "boolean",
    description: "Continue waiting for a previously submitted identical prompt after a timeout. Never submit a new prompt.",
  },
}

export function matchesQuery(query, prompt) {
  if (typeof query !== "string") return false
  const normalized = query.replace(/\r\n/g, "\n")
  const expected = prompt.replace(/\r\n/g, "\n")
  return normalized.trim() === expected.trim() ||
    normalized.trimEnd().endsWith(`<user-message>\n${expected}\n</user-message>`)
}

// Use the typed tool inputs of this feedback record, never paths in assistant prose.
export function artifactPaths(record, workDir) {
  const uploaded = new Set()
  const written = new Set()
  for (const turn of Array.isArray(record.turns) ? record.turns : []) {
    for (const call of Array.isArray(turn?.tools) ? turn.tools : []) {
      const input = call?.input
      if (call?.tool === "upload_artifact" && typeof input?.site_root === "string" &&
          typeof input.relative_path === "string") {
        uploaded.add(path.resolve(workDir, input.site_root, input.relative_path || "index.html"))
      } else if (call?.tool === "Write" && typeof input?.file_path === "string") {
        written.add(path.resolve(workDir, input.file_path))
      }
    }
  }
  return [...new Set([...uploaded, ...written])]
}

export async function collectArtifacts(contextsDir, contextId, paths, snapshot) {
  const work = path.resolve(contextsDir, contextId, "work")
  const base = path.join(work, "artifacts") + path.sep
  const canonicalWork = path.join(await fs.realpath(contextsDir), contextId, "work")
  const previous = snapshot.contexts.get(contextId)?.workFiles
  const files = []
  const delivered = new Set()
  for (const file of paths) {
    const ext = path.extname(file).toLowerCase()
    const inArtifacts = file.startsWith(base) || (process.platform === "win32" &&
      /^[a-z]:/i.test(base) && file[0]?.toUpperCase() === base[0].toUpperCase() &&
      file.slice(1).startsWith(base.slice(1)))
    if ((!images.has(ext) && !documents.has(ext)) || !inArtifacts ||
        /[\x00-\x1f<>]/.test(file) || path.relative(work, file).split(path.sep).some(p => p.startsWith("."))) continue
    try {
      const relative = path.relative(work, file)
      if (delivered.has(relative)) continue
      if (await fs.realpath(file) !== path.join(canonicalWork, relative)) continue
      const st = await fs.lstat(file)
      const old = previous?.get(relative)
      if (!st.isFile() || !st.size || st.nlink !== 1 || st.mtimeMs < snapshot.capturedAt - 1000 ||
          (old && st.size === old.size && st.mtimeMs === old.mtimeMs)) continue
      files.push({ path: file, ...(images.has(ext) ? { preview: file } : {}) })
      delivered.add(relative)
      if (files.length === 4) break
    } catch { /* Incomplete, removed or inaccessible output. */ }
  }
  return files
}
