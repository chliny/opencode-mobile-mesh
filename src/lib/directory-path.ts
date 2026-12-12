// Directory normalization shared by the connection store and the directory
// browser. The v2 server resolves a relative `location[directory]` against its
// own cwd and keeps the raw string as the location key — `POST /api/session`
// with such a location fails with "Path is not absolute". Older app builds
// accepted relative input (and a server-echoed relative directory), so every
// path that reaches a client must be resolved to an absolute one first.
// Kept dependency-free so it runs under plain `node --test`.

function stripTrailing(dir: string): string {
  if (dir === "/" || /^[a-zA-Z]:[\\/]$/.test(dir)) return dir
  return dir.replace(/[\\/]+$/, "")
}

/** True when the path is rooted: POSIX "/", Windows "C:\" or UNC "\\server". */
export function isAbsolutePath(dir: string): boolean {
  return dir.startsWith("/") || dir.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(dir)
}

/**
 * Expand `~` against the server home and resolve a relative path against it.
 * Returns null when the input is empty or cannot be made absolute (no server
 * home known yet), so callers can keep the previous directory instead of
 * sending a location the server will reject.
 */
export function resolveDirectory(input: string | undefined | null, home?: string | null): string | null {
  const trimmed = input?.trim()
  if (!trimmed) return null

  const base = home?.trim()
  const expanded =
    trimmed === "~"
      ? base ?? ""
      : base && (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
        ? `${stripTrailing(base)}/${trimmed.slice(2)}`
        : trimmed

  if (!expanded) return null
  if (isAbsolutePath(expanded)) return stripTrailing(expanded)
  if (base && isAbsolutePath(base)) return stripTrailing(`${stripTrailing(base)}/${expanded}`)
  return null
}
