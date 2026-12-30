import { spawn } from "node:child_process"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"

export interface ChangeSet {
  /** Worktree root the change set is relative to. */
  directory: string
  /** Git revision the diff is taken against: `HEAD`, or the empty tree when the repo has no commits yet. */
  base: string
  /** Changed tracked paths with status codes, credential files and symlinks removed. */
  status: string
  /** Unified diff of tracked changes (staged + unstaged) against `base`, symlinks and credential files removed. */
  diff: string
  /** Untracked regular files (not in `diff`; reviewers read them directly). */
  untracked: string[]
  /** Credential-like files and symlinks that were left out of the change set. */
  omitted: string[]
  /** Repository-relative paths of every symlink in the worktree; reviewers get read-deny rules for them. */
  symlinks: string[]
  truncated: boolean
}

/** Well-known empty tree object: diffing against it shows all tracked/staged content in a repo without commits. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const MAX_DIFF_CHARS = 80_000
/** Stop reading git output past this many bytes so a giant diff cannot exhaust memory. */
const MAX_DIFF_BYTES = MAX_DIFF_CHARS * 4
const MAX_AUX_BYTES = 4 * 1024 * 1024
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024
const MAX_STATUS_CHARS = 4_000
const MAX_UNTRACKED_LISTED = 50
const MAX_OMITTED_LISTED = 50
const MAX_SYMLINK_ENTRIES = 1_000_000
/** More symlinks than this would explode the read-deny rule list; fail closed instead. */
const MAX_SYMLINKS = 2_000
const GIT_TIMEOUT_MS = 15_000

/**
 * Hardening flags: repository-local config must not be able to run commands or
 * page output while we inspect the repo (for example `core.fsmonitor`, or
 * `.gitattributes` textconv drivers; every diff call also passes `--no-textconv`).
 */
const GIT_HARDENING = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "diff.renames=true",
  "-c",
  "diff.renameLimit=10000",
  "-c",
  "merge.renameLimit=10000",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "core.pager=cat",
]

/** Flags that make rename/copy detection independent of repository config and catch copied credentials. */
const DIFF_DETECT = ["--find-renames", "--find-copies", "--find-copies-harder"]

/** Environment for git: no inherited GIT_* overrides, no global/system config, no prompts or pagers. */
function gitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_")) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = "0"
  env.GIT_OPTIONAL_LOCKS = "0"
  env.GIT_PAGER = "cat"
  env.GIT_CONFIG_NOSYSTEM = "1"
  env.GIT_CONFIG_GLOBAL = "/dev/null"
  return env
}

/**
 * Glob patterns for files that may hold secrets. Used to keep them out of the
 * change set and mirrored by the reviewer read-deny permission rules.
 * `.env.example` is documentation, not a secret, and stays visible.
 */
export const CREDENTIAL_READ_PATTERNS = [
  "*.env",
  "*.env.*",
  ".env",
  ".env.*",
  ".envrc",
  "*.envrc",
  "**/.direnv/*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.secret",
  "id_rsa*", // sensitive SSH key glob, excluded from review diffs and prompts
  "id_ed25519*",
  "id_ecdsa*",
  "id_dsa*",
  "*.npmrc",
  "*.netrc",
  "*.pypirc",
  "*.git-credentials",
  "*.bash_history",
  "*.zsh_history",
  "credentials.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.json",
  "**/.ssh/*",
  "**/.aws/*",
  "**/.gnupg/*",
  "**/.kube/*",
  "**/.docker/config.json",
  "**/.config/gh/*",
  "**/.config/gcloud/*",
  "**/.local/share/opencode/*",
  "**/.git/config",
  "**/.git/**",
]

/**
 * True for paths that may hold secrets (env files, keys, credential stores, git internals).
 * Kept in sync with CREDENTIAL_READ_PATTERNS: env-like names containing `.env` or `.env.*`
 * (except `.env.example`), key/credential basenames, and sensitive directories.
 */
export function isCredentialPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "")
  const base = norm.split("/").pop() ?? norm
  const lower = base.toLowerCase()
  const lowerPath = norm.toLowerCase()
  // Sensitive directories always win, even for files named like documentation examples.
  if (/(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.git)(\/|$)/.test(lowerPath)) return true
  if (/(^|\/)\.docker\/config\.json$/.test(lowerPath)) return true
  if (/(^|\/)\.config\/(gh|gcloud)\//.test(lowerPath)) return true
  if (/(^|\/)\.local\/share\/opencode\//.test(lowerPath)) return true
  if (lower === ".env.example" || lower.endsWith(".env.example")) return false
  // .env, .env.local, .env.production, prod.env, app.env.local, .envrc — anything with an env-file name.
  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.includes(".env.") ||
    lower.endsWith(".env") ||
    lower === ".envrc" ||
    lower.endsWith(".envrc")
  ) {
    return true
  }
  if (/(^|\/)\.direnv(\/|$)/.test(lowerPath)) return true
  if (/\.(pem|key|p12|pfx|secret)$/.test(lower)) return true
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(lower)) return true
  if (
    /\.(npmrc|netrc|pypirc|git-credentials|bash_history|zsh_history)$/.test(lower) ||
    /^(\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.bash_history|\.zsh_history|credentials\.json|secrets\.ya?ml|secrets\.json)$/.test(
      lower,
    )
  ) {
    return true
  }
  return false
}

interface GitResult {
  stdout: string
  stderr: string
  code: number | null
  truncated: boolean
  timedOut: boolean
}

interface GitOptions {
  maxBytes: number
  timeoutMs?: number
}

/**
 * Run git against an explicit `--git-dir` / `--work-tree` so repository-local
 * config (for example `core.worktree`) and inherited GIT_* variables cannot
 * redirect reads outside the reviewed worktree. Output is capped and the child
 * is killed on cap or timeout.
 */
function gitBounded(root: string, gitDir: string | undefined, args: string[], options: GitOptions): Promise<GitResult> {
  const globalArgs = ["-C", root, "--no-pager", ...GIT_HARDENING]
  if (gitDir) globalArgs.push(`--git-dir=${gitDir}`, `--work-tree=${root}`)
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...globalArgs, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: gitEnv(),
    })
    const chunks: Buffer[] = []
    const errs: Buffer[] = []
    let size = 0
    let errSize = 0
    let truncated = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, options.timeoutMs ?? GIT_TIMEOUT_MS)
    ;(timer as any)?.unref?.()
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return
      const room = options.maxBytes - size
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room))
        size += Math.max(0, room)
        truncated = true
        child.kill("SIGKILL")
      } else {
        chunks.push(chunk)
        size += chunk.length
      }
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (errSize >= 64 * 1024) return
      const room = 64 * 1024 - errSize
      errs.push(chunk.length > room ? chunk.subarray(0, room) : chunk)
      errSize += Math.min(chunk.length, room)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      let stderr = Buffer.concat(errs).toString("utf8")
      if (timedOut) stderr = stderr || `git ${args[0] ?? ""} timed out after ${options.timeoutMs ?? GIT_TIMEOUT_MS}ms`
      resolve({
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr,
        code: timedOut ? null : code,
        truncated,
        timedOut,
      })
    })
  })
}

async function git(
  root: string,
  gitDir: string,
  args: string[],
  maxBytes = MAX_AUX_BYTES,
): Promise<GitResult> {
  const result = await gitBounded(root, gitDir, args, { maxBytes })
  if (result.code !== 0 && !result.truncated) {
    const detail = result.stderr.trim()
    throw new Error(detail || `git ${args[0]} exited with ${result.code ?? "signal"}`)
  }
  return result
}

interface RepoLocation {
  /** Worktree root (real path). All git paths are relative to this directory. */
  root: string
  /** Absolute git dir (`.git` or a linked worktree's git dir). */
  gitDir: string
}

/**
 * Locate the worktree containing `directory`. The git dir is found with plain
 * discovery; the worktree root is the nearest ancestor whose `.git` entry
 * (directory or `gitdir:` pointer file) resolves to that same git dir. This
 * rejects crafted git-dir pointers and ignores hostile `core.worktree` config.
 */
async function resolveRepo(directory: string): Promise<RepoLocation> {
  const probe = await gitBounded(directory, undefined, ["rev-parse", "--absolute-git-dir"], { maxBytes: 4096 })
  if (probe.code !== 0) {
    throw new Error(probe.stderr.trim() || `not a git repository: ${directory}`)
  }
  const rawGitDir = probe.stdout.trim()
  if (!rawGitDir) throw new Error(`not a git repository: ${directory}`)
  let gitDir: string
  try {
    gitDir = realpathSync(rawGitDir)
  } catch {
    gitDir = rawGitDir
  }
  let realDirectory = directory
  try {
    realDirectory = realpathSync(directory)
  } catch {
    // Keep the raw directory; walking up still works if it exists.
  }
  let dir = realDirectory
  let root: string | null = null
  for (;;) {
    const candidate = join(dir, ".git")
    if (existsSync(candidate)) {
      let target: string | null = null
      try {
        const stat = lstatSync(candidate)
        if (stat.isDirectory()) {
          target = realpathSync(candidate)
        } else if (stat.isFile()) {
          // Linked worktree or submodule: `.git` is a `gitdir: <path>` pointer relative to this directory.
          const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(candidate, "utf8"))
          if (match) target = realpathSync(resolve(dir, match[1]!.trim()))
        }
      } catch {
        target = null
      }
      if (target === gitDir) {
        root = dir
        break
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (!root) throw new Error(`cannot verify the git worktree root for ${directory}`)
  const rel = relative(root, realDirectory)
  if (rel.startsWith("..")) throw new Error(`${directory} is not inside the git worktree ${root}`)
  return { root, gitDir }
}

/** Decode a git C-quoted path (`"a/foo\"bar"`) or return the raw path unchanged. */
export function unquoteGitPath(raw: string): string {
  const s = raw.trim()
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) return s
  let out = ""
  let i = 1
  while (i < s.length - 1) {
    const ch = s[i]!
    if (ch !== "\\") {
      out += ch
      i++
      continue
    }
    i++
    const esc = s[i++]
    if (esc === undefined) break
    if (esc === "n") out += "\n"
    else if (esc === "t") out += "\t"
    else if (esc === "r") out += "\r"
    else if (esc === "b") out += "\b"
    else if (esc === "f") out += "\f"
    else if (esc === "v") out += "\v"
    else if (esc === "a") out += "\x07"
    else if (esc === '"' || esc === "\\" || esc === "/") out += esc
    else if (esc >= "0" && esc <= "7") {
      let oct = esc
      while (oct.length < 3 && i < s.length - 1 && s[i]! >= "0" && s[i]! <= "7") oct += s[i++]
      out += String.fromCharCode(parseInt(oct, 8))
    } else out += esc
  }
  return out
}

interface RawEntry {
  oldMode: string
  newMode: string
  status: string
  oldPath: string
  newPath: string
}

/** Parse `git diff --raw -z` output: NUL-separated, no path quoting. */
function parseRawDiffZ(output: string): RawEntry[] {
  const tokens = output.split("\0")
  const entries: RawEntry[] = []
  let i = 0
  while (i < tokens.length) {
    const head = tokens[i++] ?? ""
    if (!head) continue
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(head)
    if (!m) continue
    const first = tokens[i++] ?? ""
    if (m[5]!.startsWith("R") || m[5]!.startsWith("C")) {
      const second = tokens[i++] ?? first
      entries.push({ oldMode: m[1]!, newMode: m[2]!, status: m[5]!, oldPath: first, newPath: second })
    } else {
      entries.push({ oldMode: m[1]!, newMode: m[2]!, status: m[5]!, oldPath: first, newPath: first })
    }
  }
  return entries
}

/** Parse `git status --short -z --untracked-files=no` into lines, skipping blocked paths. */
function parseStatusZ(output: string, blocked: Set<string>, omitted: Set<string>): string {
  const tokens = output.split("\0")
  const lines: string[] = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i++] ?? ""
    if (token.length < 4) continue
    const xy = token.slice(0, 2)
    const path = token.slice(3)
    let oldPath: string | null = null
    if (xy[0] === "R" || xy[0] === "C") oldPath = tokens[i++] ?? null
    const candidates = [path, ...(oldPath ? [oldPath] : [])]
    const hit = candidates.find((p) => blocked.has(p) || isCredentialPath(p))
    if (hit) {
      omitted.add(isCredentialPath(hit) ? hit : path)
      continue
    }
    lines.push(oldPath ? `${xy} ${oldPath} -> ${path}` : `${xy} ${path}`)
  }
  return lines.join("\n")
}

/** Candidate paths of a unified-diff section (handles git C-quoted paths). */
function sectionPaths(lines: string[]): string[] {
  const paths = new Set<string>()
  const header = lines[0] ?? ""
  if (header.startsWith("diff --git ")) {
    const rest = header.slice("diff --git ".length)
    // Tokenize two path tokens, honouring double-quoted C-quoted paths.
    const tokens: string[] = []
    let i = 0
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === " ") i++
      if (i >= rest.length) break
      if (rest[i] === '"') {
        let j = i + 1
        while (j < rest.length) {
          if (rest[j] === "\\") {
            j += 2
            continue
          }
          if (rest[j] === '"') {
            j++
            break
          }
          j++
        }
        tokens.push(unquoteGitPath(rest.slice(i, j)))
        i = j
      } else {
        // Unquoted header paths are ambiguous when a path contains " b/"; the
        // ---/+++/rename lines below give the exact path, so only use this as a hint.
        const idx = rest.indexOf(" b/", i)
        if (idx < 0) {
          tokens.push(rest.slice(i))
          break
        }
        tokens.push(rest.slice(i, idx))
        i = idx + 1
      }
    }
    for (const token of tokens) {
      const p = token.startsWith("a/") || token.startsWith("b/") ? token.slice(2) : token
      if (p) paths.add(p)
    }
  }
  let inHunk = false
  for (const line of lines) {
    if (line.startsWith("@@")) {
      inHunk = true
      continue
    }
    if (inHunk) continue
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      let p = unquoteGitPath(line.slice(4))
      if (p === "/dev/null") continue
      if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2)
      if (p) paths.add(p)
    } else if (
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ")
    ) {
      const p = unquoteGitPath(line.slice(line.indexOf(" ") + 1))
      if (p) paths.add(p)
    } else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      const body = line.slice("Binary files ".length, -" differ".length)
      for (const part of body.split(" and ")) {
        let p = unquoteGitPath(part)
        if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2)
        if (p) paths.add(p)
      }
    }
  }
  return [...paths]
}

/**
 * Split a unified diff into per-file sections, dropping blocked/credential
 * sections. A section is kept only when at least one parsed path is a known
 * path from the machine-readable raw diff and none of its paths are blocked.
 */
function filterDiff(diff: string, blocked: Set<string>, knownPaths: Set<string>, omitted: Set<string>): string {
  if (!diff.trim()) return ""
  const sections: string[] = []
  let current: string[] = []
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (current.length > 0) sections.push(current.join("\n"))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) sections.push(current.join("\n"))

  const kept: string[] = []
  for (const section of sections) {
    const lines = section.split("\n")
    const paths = sectionPaths(lines)
    const hit = paths.find((p) => blocked.has(p) || isCredentialPath(p))
    if (hit) {
      omitted.add(hit)
      continue
    }
    if (paths.length === 0 || !paths.some((p) => knownPaths.has(p))) {
      // Cannot tie this section to a known raw-diff path: drop it rather than risk a leak.
      omitted.add("(unparseable diff section omitted)")
      continue
    }
    kept.push(section)
  }
  return kept.join("\n").trim()
}

/**
 * Walk the worktree (skipping `.git`) for symlinks, including ignored paths and
 * links that replace tracked files. Bounded so huge `node_modules` trees cannot
 * hang a review; `complete: false` means the listing was cut off and the caller
 * must fail closed (an unlisted symlink would be readable by reviewers).
 */
export async function walkSymlinks(
  root: string,
  limit = MAX_SYMLINK_ENTRIES,
): Promise<{ links: string[]; complete: boolean }> {
  const links: string[] = []
  let seen = 0
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdir(dir.abs, { withFileTypes: true })
    } catch (error: any) {
      if (error?.code === "ENOENT") continue
      // An unreadable directory could hide symlinks from the deny list: fail closed.
      return { links, complete: false }
    }
    for (const entry of entries) {
      const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name
      if (!dir.rel && entry.name === ".git") continue
      seen += 1
      if (seen > limit) return { links, complete: false }
      const abs = join(dir.abs, entry.name)
      if (entry.isSymbolicLink()) {
        links.push(rel)
      } else if (entry.isDirectory()) {
        stack.push({ abs, rel })
      }
    }
  }
  return { links, complete: true }
}

/**
 * Collect the uncommitted change set that reviewers inspect. The engine does
 * this itself so reviewer sessions never need shell access: git runs as
 * read-only, hardened inspection here, and reviewers only receive the
 * sanitized text.
 */
export async function collectChangeSet(directory: string): Promise<ChangeSet> {
  let status = ""
  let diff = ""
  let untracked: string[] = []
  const symlinks = new Set<string>()
  let truncated = false
  let base = EMPTY_TREE
  const omitted = new Set<string>()
  let root = directory
  try {
    const repo = await resolveRepo(directory)
    root = repo.root
    const { gitDir } = repo

    const head = await gitBounded(root, gitDir, ["rev-parse", "--verify", "--quiet", "HEAD"], { maxBytes: 1024 })
    if (head.code === 0) base = "HEAD"
    const [rawRes, statusRes, diffRes, untrackedRes] = await Promise.all([
      git(root, gitDir, ["diff", "--raw", "-z", ...DIFF_DETECT, "--no-ext-diff", "--no-textconv", base, "--"]),
      git(root, gitDir, ["status", "--short", "-z", "--untracked-files=no"]),
      gitBounded(
        root,
        gitDir,
        ["diff", "--no-color", ...DIFF_DETECT, "--no-ext-diff", "--no-textconv", base, "--"],
        { maxBytes: MAX_DIFF_BYTES },
      ),
      git(root, gitDir, ["ls-files", "--others", "--exclude-standard", "-z"], MAX_UNTRACKED_BYTES),
    ])
    if (diffRes.code !== 0 && !diffRes.truncated) {
      throw new Error(diffRes.stderr.trim() || `git diff exited with ${diffRes.code ?? "signal"}`)
    }
    if (rawRes.truncated || statusRes.truncated || diffRes.truncated || untrackedRes.truncated) truncated = true
    // If git skipped inexact rename/copy detection, a renamed credential could show up as a plain add.
    for (const res of [rawRes, diffRes]) {
      if (/rename detection was skipped/i.test(res.stderr)) {
        throw new Error("git skipped inexact rename detection; refusing to build an unfiltered change set")
      }
    }
    // Every worktree symlink (tracked, untracked or ignored) gets a read-deny rule.
    const walked = await walkSymlinks(root)
    if (!walked.complete) {
      throw new Error("cannot enumerate worktree symlinks safely (unreadable directory or entry limit); refusing to review")
    }
    for (const link of walked.links) symlinks.add(link)
    if (symlinks.size > MAX_SYMLINKS) {
      throw new Error(`worktree has ${symlinks.size} symlinks; refusing to review with incomplete read-deny rules`)
    }

    // Blocked paths come from machine-readable output: credential-like paths and every symlink.
    const blocked = new Set<string>()
    const knownPaths = new Set<string>()
    for (const entry of parseRawDiffZ(rawRes.stdout)) {
      const paths = [entry.oldPath, entry.newPath].filter(Boolean)
      for (const p of paths) knownPaths.add(p)
      const isLink = entry.oldMode === "120000" || entry.newMode === "120000"
      const credential = paths.find((p) => isCredentialPath(p))
      if (isLink || credential) {
        if (isLink) for (const p of paths) symlinks.add(p)
        for (const p of paths) blocked.add(p)
        if (credential) omitted.add(credential)
        else for (const p of paths) omitted.add(p)
      }
    }
    status = parseStatusZ(statusRes.stdout, blocked, omitted)
    if (status.length > MAX_STATUS_CHARS) {
      status = status.slice(0, MAX_STATUS_CHARS)
      truncated = true
    }
    diff = filterDiff(diffRes.stdout, blocked, knownPaths, omitted)
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS)
      truncated = true
    }
    for (const file of untrackedRes.stdout.split("\0")) {
      if (!file) continue
      if (blocked.has(file) || isCredentialPath(file)) {
        omitted.add(file)
        continue
      }
      // The worktree walk already listed every symlink (tracked, untracked and ignored).
      if (symlinks.has(file)) {
        omitted.add(file)
        continue
      }
      untracked.push(file)
    }
  } catch (error: any) {
    const detail = String(error?.stderr || error?.message || error).trim()
    throw new Error(`cannot read git changes in ${directory}${detail ? `: ${detail}` : ""}`)
  }
  if (truncated) diff = `${diff}\n… (truncated)`
  return {
    directory: root,
    base,
    status: status.trimEnd(),
    diff: diff.trim(),
    untracked,
    omitted: [...omitted].sort(),
    symlinks: [...symlinks].sort(),
    truncated,
  }
}

/** Render a change set as the prompt section reviewers read. */
export function formatChangeSet(changeSet: ChangeSet): string {
  const parts: string[] = []
  parts.push(`Repository directory: ${changeSet.directory}`)
  parts.push("## git status --short")
  parts.push(changeSet.status ? `\`\`\`\n${changeSet.status}\n\`\`\`` : "(clean)")
  if (changeSet.untracked.length > 0) {
    parts.push("## Untracked files (not in the diff below — read them with the read tool)")
    for (const file of changeSet.untracked.slice(0, MAX_UNTRACKED_LISTED)) parts.push(`- ${file}`)
    if (changeSet.untracked.length > MAX_UNTRACKED_LISTED) {
      parts.push(`- … and ${changeSet.untracked.length - MAX_UNTRACKED_LISTED} more`)
    }
  }
  if (changeSet.omitted.length > 0) {
    parts.push("## Omitted files (credential-like files and symlinks are not shown or readable)")
    for (const file of changeSet.omitted.slice(0, MAX_OMITTED_LISTED)) parts.push(`- ${file}`)
  }
  const label = changeSet.base === "HEAD" ? "HEAD" : "empty tree (no commits yet)"
  parts.push(`## git diff ${label} (staged + unstaged tracked changes)`)
  parts.push(changeSet.diff ? `\`\`\`diff\n${changeSet.diff}\n\`\`\`` : "(no tracked changes)")
  if (changeSet.truncated) {
    parts.push("(The change set above was truncated. Read the changed files directly with the read tool to see the rest.)")
  }
  return parts.join("\n\n")
}
