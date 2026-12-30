import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectChangeSet, EMPTY_TREE, formatChangeSet, isCredentialPath, walkSymlinks } from "../src/changes.ts"

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "swarmi-changes-"))
  git(dir, "init", "-q")
  git(dir, "config", "user.email", "t@t")
  git(dir, "config", "user.name", "t")
  return dir
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" })
}

test("isCredentialPath flags secret files and keeps .env.example", () => {
  for (const p of [".env", "config/.env", "prod.env", ".env.local", "prod.env.local", "app.env.production", "config.env.json", "keys/server.pem", "tls.key", "id_rsa", "id_ed25519.pub", ".npmrc", "app.npmrc", "sub/.netrc", ".ssh/config", ".aws/credentials", ".AWS/credentials", ".git-credentials", ".git/config"]) {
    assert.equal(isCredentialPath(p), true, p)
  }
  for (const p of ["src/index.ts", "src/environment.ts", ".env.example", "config/.env.example", "docs/key.md", "keys/keystore.txt"]) {
    assert.equal(isCredentialPath(p), false, p)
  }
  for (const p of [".ssh/.env.example", ".config/gh/.env.example", ".git/config.worktree"]) {
    assert.equal(isCredentialPath(p), true, p)
  }
})

test("unborn HEAD: diff against the empty tree includes staged and unstaged edits", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, "f.txt"), "a\n")
    git(dir, "add", "f.txt")
    writeFileSync(join(dir, "f.txt"), "a\nb\n")
    writeFileSync(join(dir, "untracked.txt"), "hello\n")
    const cs = await collectChangeSet(dir)
    assert.equal(cs.base, EMPTY_TREE)
    assert.match(cs.diff, /\+b/)
    assert.match(cs.diff, /\+a/)
    assert.deepEqual(cs.untracked, ["untracked.txt"])
    assert.match(formatChangeSet(cs), /empty tree \(no commits yet\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tracked changes against HEAD include staged + unstaged edits", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, "f.txt"), "one\n")
    git(dir, "add", "f.txt")
    git(dir, "commit", "-qm", "base")
    writeFileSync(join(dir, "f.txt"), "one\ntwo\n")
    git(dir, "add", "f.txt")
    writeFileSync(join(dir, "f.txt"), "one\ntwo\nthree\n")
    const cs = await collectChangeSet(dir)
    assert.equal(cs.base, "HEAD")
    assert.match(cs.diff, /\+two/)
    assert.match(cs.diff, /\+three/)
    assert.match(formatChangeSet(cs), /git diff HEAD/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("credential files and symlinks are left out of the change set", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "BASE=1\n")
    writeFileSync(join(dir, ".env.example"), "BASE=\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")

    writeFileSync(join(dir, ".env"), "BASE=1\nSECRET_TOKEN=supersecret\n")
    writeFileSync(join(dir, ".env.example"), "BASE=\n# documented\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 2\n")
    writeFileSync(join(dir, "notes.txt"), "normal untracked file\n")
    symlinkSync(join(dir, ".env"), join(dir, "link-to-env.txt"))
    symlinkSync(".env", join(dir, "link-relative.txt"))

    const cs = await collectChangeSet(dir)
    const prompt = formatChangeSet(cs)
    // Secrets never reach the reviewers...
    assert.equal(prompt.includes("supersecret"), false)
    assert.equal(cs.diff.includes("a/.env b/.env"), false)
    assert.equal(/(^|\s)\.env$/m.test(cs.status), false)
    assert.ok(cs.omitted.includes(".env"))
    assert.ok(cs.omitted.includes("link-to-env.txt"))
    assert.ok(cs.omitted.includes("link-relative.txt"))
    // ...but ordinary changes and .env.example still do.
    assert.match(cs.diff, /export const a = 2/)
    assert.match(cs.diff, /# documented/)
    assert.deepEqual(cs.untracked, ["notes.txt"])
    assert.match(prompt, /## Omitted files/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("non-repositories fail with a clear error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swarmi-norepo-"))
  try {
    await assert.rejects(() => collectChangeSet(dir), /cannot read git changes/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("git-quoted paths with quotes or backslashes cannot bypass the credential filter", async () => {
  const dir = tempRepo()
  try {
    mkdirSync(join(dir, 'cfg"x'))
    writeFileSync(join(dir, 'cfg"x', ".env"), "SECRET=1\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    writeFileSync(join(dir, 'cfg"x', ".env"), "SECRET=quoted-value\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 2\n")
    const cs = await collectChangeSet(dir)
    const prompt = formatChangeSet(cs)
    assert.equal(prompt.includes("quoted-value"), false)
    assert.ok(cs.omitted.includes('cfg"x/.env'))
    assert.match(cs.diff, /export const a = 2/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tracked and staged symlinks are omitted from the change set", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "BASE=1\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    symlinkSync(".env", join(dir, "notes.md"))
    git(dir, "add", "notes.md")
    writeFileSync(join(dir, "app.ts"), "export const a = 2\n")
    const cs = await collectChangeSet(dir)
    const prompt = formatChangeSet(cs)
    assert.equal(cs.diff.includes("notes.md"), false)
    assert.equal(cs.status.includes("notes.md"), false)
    assert.ok(cs.omitted.includes("notes.md"))
    assert.equal(prompt.includes("notes.md"), true) // listed only as omitted, never as reviewable content
    assert.equal(prompt.includes("new file mode 120000"), false)
    assert.match(cs.diff, /export const a = 2/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a credential file renamed to a normal name is still kept out of the diff", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "SECRET=renamed-secret\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    git(dir, "mv", ".env", "prod.txt")
    const cs = await collectChangeSet(dir)
    assert.equal(cs.diff.includes("renamed-secret"), false)
    assert.equal(cs.diff.includes("prod.txt"), false)
    assert.ok(cs.omitted.includes(".env"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a repo with diff.renames=false cannot leak a renamed credential file", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "SECRET=renamed-local-config\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    git(dir, "config", "diff.renames", "false")
    git(dir, "mv", ".env", "prod.txt")
    const cs = await collectChangeSet(dir)
    assert.equal(cs.diff.includes("renamed-local-config"), false)
    assert.equal(cs.diff.includes("prod.txt"), false)
    assert.ok(cs.omitted.includes(".env"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a copy of a credential file under a new name is detected and omitted", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "SECRET=copied-secret-value\n")
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    writeFileSync(join(dir, "config.txt"), "SECRET=copied-secret-value\n")
    git(dir, "add", "config.txt")
    const cs = await collectChangeSet(dir)
    assert.equal(cs.diff.includes("copied-secret-value"), false)
    assert.equal(cs.diff.includes("config.txt"), false)
    assert.ok(cs.omitted.includes(".env"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tracked symlinks are reported for read-deny rules, including unchanged ones", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".env"), "BASE=1\n")
    symlinkSync(".env", join(dir, "unchanged-link.md"))
    writeFileSync(join(dir, "app.ts"), "export const a = 1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    symlinkSync(".env", join(dir, "new-link.md"))
    writeFileSync(join(dir, "app.ts"), "export const a = 2\n")
    const cs = await collectChangeSet(dir)
    assert.deepEqual(cs.symlinks, ["new-link.md", "unchanged-link.md"])
    assert.ok(cs.omitted.includes("new-link.md"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("large diffs are truncated with a marker instead of failing", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, "big.txt"), "seed\n")
    git(dir, "add", "big.txt")
    git(dir, "commit", "-qm", "base")
    const lines = Array.from({ length: 12000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n")
    writeFileSync(join(dir, "big.txt"), `${lines}\n`)
    const cs = await collectChangeSet(dir)
    assert.equal(cs.truncated, true)
    assert.ok(cs.diff.length <= 80_000 + 40)
    assert.match(cs.diff, /… \(truncated\)$/)
    const prompt = formatChangeSet(cs)
    assert.match(prompt, /The change set above was truncated/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("hunk lines that look like diff headers do not drop the whole section", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, "notes.md"), "keep\n-- .env\nkeep\n")
    git(dir, "add", "notes.md")
    git(dir, "commit", "-qm", "base")
    writeFileSync(join(dir, "notes.md"), "keep\n++ .env\nkeep\n")
    const cs = await collectChangeSet(dir)
    assert.match(cs.diff, /\+\+ \.env/)
    assert.ok(cs.diff.includes("notes.md"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ignored symlinks and symlinks replacing tracked files are collected for read-deny rules", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, ".gitignore"), "*.log\n")
    writeFileSync(join(dir, "notes.txt"), "regular file\n")
    writeFileSync(join(dir, ".env"), "SECRET=1\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    symlinkSync(".env", join(dir, "debug.log")) // ignored by .gitignore
    rmSync(join(dir, "notes.txt"))
    symlinkSync(".env", join(dir, "notes.txt")) // replaces a tracked file in the worktree (unstaged typechange)
    const cs = await collectChangeSet(dir)
    assert.ok(cs.symlinks.includes("debug.log"), "ignored symlink listed")
    assert.ok(cs.symlinks.includes("notes.txt"), "typechange symlink listed")
    assert.ok(cs.omitted.includes("notes.txt"))
    assert.equal(cs.diff.includes("notes.txt"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reviewing from a subdirectory uses the repository worktree root and the real change set", async () => {
  const dir = tempRepo()
  try {
    mkdirSync(join(dir, "packages", "app"), { recursive: true })
    writeFileSync(join(dir, "packages", "app", "index.ts"), "export const a = 1\n")
    writeFileSync(join(dir, "root.txt"), "root\n")
    git(dir, "add", "-A")
    git(dir, "commit", "-qm", "base")
    writeFileSync(join(dir, "packages", "app", "index.ts"), "export const a = 2\n")
    writeFileSync(join(dir, "root.txt"), "root2\n")
    // A hostile repo-local core.worktree must not redirect the review either.
    git(dir, "config", "core.worktree", "/")
    const cs = await collectChangeSet(join(dir, "packages", "app"))
    assert.equal(cs.directory, realpathSync(dir))
    assert.match(cs.diff, /packages\/app\/index\.ts/)
    assert.match(cs.diff, /root\.txt/)
    assert.equal(cs.diff.includes("deleted file mode"), false)
    assert.match(cs.status, /M packages\/app\/index\.ts/)
    assert.match(cs.status, /M root\.txt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("walkSymlinks reports an incomplete walk so the review can fail closed", async () => {
  const dir = tempRepo()
  try {
    writeFileSync(join(dir, "a.txt"), "a\n")
    writeFileSync(join(dir, "b.txt"), "b\n")
    symlinkSync("a.txt", join(dir, "link"))
    const partial = await walkSymlinks(dir, 1)
    assert.equal(partial.complete, false)
    const full = await walkSymlinks(dir)
    assert.equal(full.complete, true)
    assert.deepEqual(full.links, ["link"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
