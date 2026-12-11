// SDK client wrapper for React Native
// We create our own lightweight client that mirrors the opencode SDK patterns
// but works in React Native environment
// expo/fetch provides WinterCG-compliant fetch with ReadableStream support for SSE
import { fetch as expoFetch } from "expo/fetch"
import { buildRequestHeaders } from "./headers"
import { SSEParser } from "./sse"
import { apiErrorFor } from "./api-error"
import { loadSessionList } from "./session-list"
import { log } from "./logbuffer"
import type { FileRoot } from "./file-roots"
import { readWithTimeout } from "./sse-liveness"

export { ApiAuthError, isAuthError } from "./api-error"

export interface ClientConfig {
  baseUrl: string
  directory?: string
  auth?: {
    username: string
    password: string
  }
}

export interface Session {
  id: string
  slug: string
  projectID: string
  directory: string
  parentID?: string
  title: string
  version: string
  share?: { url: string }
  time: {
    created: number
    updated: number
    compacting?: number
    archived?: number
  }
  summary?: {
    additions: number
    deletions: number
    files: number
    diffs?: FileDiff[]
  }
  // Present while a message (and everything after it) is pending revert —
  // the server keeps the underlying messages until the next prompt/summarize
  // call runs cleanup (or the revert is undone via session.unrevert).
  revert?: {
    messageID: string
    partID?: string
  }
}

export interface Message {
  id: string
  sessionID: string
  role: "user" | "assistant"
  parentID?: string
  time: {
    created: number
    completed?: number
  }
  // User message fields
  agent?: string
  model?: { providerID: string; modelID: string }
  summary?: {
    title?: string
    body?: string
    diffs: FileDiff[]
  }
  // Assistant message fields
  modelID?: string
  providerID?: string
  cost?: number
  tokens?: {
    input: number
    output: number
    reasoning?: number
    cache?: { read: number; write: number }
  }
  // Current servers use { name, data: { message } }; older servers may send
  // a flat message object.
  error?: {
    message?: string
    name?: string
    data?: { message?: string; responseBody?: string }
  }
  finish?: string
}

export interface FileDiff {
  file?: string
  patch?: string
  additions: number
  deletions: number
  status?: "added" | "deleted" | "modified"
}

export interface FileContent {
  type: "text" | "binary"
  content: string
  diff?: string
  encoding?: "base64"
  mimeType?: string
}

export interface FileSelection {
  startLine: number
  startChar: number
  endLine: number
  endChar: number
}

export interface PromptFileReference {
  path: string
  text: string
  start: number
  end: number
  selection?: FileSelection
  comment?: string
  preview?: string
  origin?: "review" | "file"
}

export type PromptPartInput =
  | { type: "text"; text: string; synthetic?: boolean; metadata?: Record<string, unknown> }
  | {
      type: "file"
      mime: string
      url: string
      filename?: string
      source?: {
        type: "file"
        path: string
        text: { value: string; start: number; end: number }
      }
    }

// API returns messages with parts embedded
export interface MessageWithParts {
  info: Message
  parts: Part[]
}

export interface Part {
  id: string
  sessionID?: string
  messageID: string
  type:
    | "text"
    | "reasoning"
    | "tool"
    | "file"
    | "snapshot"
    | "patch"
    | "step-start"
    | "step-finish"
    | "subtask"
    | "retry"
    | "compaction"
    | "agent"
  // Text / reasoning part
  text?: string
  synthetic?: boolean
  // Patch part
  hash?: string
  files?: string[]
  // Tool part
  tool?: string
  callID?: string
  state?: {
    status: "pending" | "running" | "completed" | "error"
    input?: unknown
    output?: unknown
    title?: string
    error?: { message: string }
    time?: { start?: number; end?: number }
    // Tool-specific metadata. The task tool writes the spawned subagent's
    // session ID here (`sessionId`) once the child session exists.
    metadata?: Record<string, unknown>
  }
  // Timing
  time?: { start?: number; end?: number }
  // File part
  mime?: string
  url?: string
  filename?: string
  source?: {
    type: "file" | "resource"
    path?: string
    text?: { value: string; start: number; end: number }
  }
}

export interface Agent {
  name: string
  description?: string
  mode: "subagent" | "primary" | "all"
  native?: boolean
  hidden?: boolean
  topP?: number
  temperature?: number
  color?: string
  model?: { modelID: string; providerID: string }
  prompt?: string
  options: Record<string, unknown>
  steps?: number
}

export interface Command {
  name: string
  description?: string
  agent?: string
  model?: string
  mcp?: boolean
  template: string
  subtask?: boolean
  hints: string[]
}

export interface Project {
  id: string
  name?: string
  path: {
    cwd: string
    root: string
    absolute: string
  }
}

export interface VcsStatus {
  branch?: string
  default_branch?: string
}

export interface FileEntry {
  name: string
  path: string
  absolute: string
  type: "file" | "directory"
  ignored: boolean
}

export interface Event {
  type: string
  properties: Record<string, unknown>
}

export interface HealthResponse {
  healthy: boolean
  version: string
}

export interface PtyInfo {
  id: string
  title: string
  command: string
  args: string[]
  cwd: string
  status: "running" | "exited"
  pid: number
  exitCode?: number
}

export interface PtyConnectToken {
  ticket: string
  api: boolean
}

const REQUEST_TIMEOUT_MS = 30_000
const VCS_DIFF_TIMEOUT_MS = 120_000
const SESSION_MESSAGES_TIMEOUT_MS = 60_000

// Thrown by request() on a non-2xx response. Carries the HTTP status so
// callers can distinguish e.g. 404 (older server, endpoint missing) from
// other failures without parsing the message string.
export class ApiError extends Error {
  status: number
  constructor(status: number, body: string) {
    super(`API Error: ${status} - ${body}`)
    this.name = "ApiError"
    this.status = status
  }
}

function createHeaders(config: ClientConfig): HeadersInit {
  return buildRequestHeaders(config)
}

// `timeoutMs` lets specific callers (e.g. the onboarding health-check) fail
// faster than the general REQUEST_TIMEOUT_MS used by real session calls.
// Leave it unset to get the default.
async function request<T>(
  config: ClientConfig,
  path: string,
  options: RequestInit = {},
  timeoutMs?: number,
): Promise<T> {
  const url = `${config.baseUrl}${path}`
  const headers = { ...createHeaders(config), ...options.headers }
  const response = await fetchWithTimeout(
    url,
    {
      ...options,
      headers,
    },
    timeoutMs,
  )

  if (!response.ok) {
    const error = await response.text()
    throw apiErrorFor(response.status, `API Error: ${response.status} - ${error}`)
  }

  return response.json()
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const parentSignal = options.signal
  if (parentSignal?.aborted) throw new Error("Request aborted")

  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onParentAbort = () => controller.abort()
  parentSignal?.addEventListener("abort", onParentAbort)

  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (error) {
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
    parentSignal?.removeEventListener("abort", onParentAbort)
  }
}

export function createClient(config: ClientConfig) {
  // Normalize once: a trailing slash on baseUrl (e.g. pasted into Advanced
  // mode or the Edit screen) would otherwise survive into every
  // `${config.baseUrl}${path}` concatenation below as a double slash, which
  // every request then fails against (while the diagnostics probe, which
  // reconstructs a clean URL, reports "works now"). A bare URL with no
  // trailing slash is untouched.
  config = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, "") }
  const locationQuery = () => {
    const query = new URLSearchParams()
    if (config.directory) query.set("location[directory]", config.directory)
    return query.toString()
  }
  const legacyQuery = () => (config.directory ? `?directory=${encodeURIComponent(config.directory)}` : "")
  const unwrapPty = <T>(value: T | { data?: T }): T => {
    if (typeof value === "object" && value !== null && "data" in value && value.data !== undefined) return value.data as T
    return value as T
  }
  const ptyRequest = async <T>(path: string, legacyPath: string, options: RequestInit = {}) => {
    try {
      return unwrapPty(await request<T | { data?: T }>(config, `/api${path}`, options))
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error
      return unwrapPty(await request<T | { data?: T }>(config, legacyPath, options))
    }
  }
  const ptyPath = (path: string) => {
    const query = locationQuery()
    return `${path}${query ? `?${query}` : ""}`
  }
  return {
    global: {
      // `timeoutMs` overrides the default REQUEST_TIMEOUT_MS — used by the
      // onboarding connection test to fail fast on a bad/unreachable IP
      // instead of hanging for the full 30s (issue: first-run bounce).
      health: (timeoutMs?: number) => request<HealthResponse>(config, "/global/health", {}, timeoutMs),
      // SSE event stream - returns async iterator
      // Pass an AbortSignal to cancel the connection
      async *events(signal?: AbortSignal, onActivity?: () => void): AsyncGenerator<Event> {
        const url = `${config.baseUrl}/global/event`
        const headers = createHeaders(config)
        // Remove Content-Type for SSE (it's text/event-stream)
        delete (headers as Record<string, string>)["Content-Type"]

        const streamController = new AbortController()
        const abortStream = () => streamController.abort()
        signal?.addEventListener("abort", abortStream)
        if (signal?.aborted) abortStream()

        // Must use expo/fetch for ReadableStream support on native
        const response = await expoFetch(url, { headers, signal: streamController.signal }).catch((error) => {
          signal?.removeEventListener("abort", abortStream)
          throw error
        })
        if (!response.ok || !response.body) {
          signal?.removeEventListener("abort", abortStream)
          throw apiErrorFor(response.status, `Failed to connect to event stream: ${response.status}`)
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SSEParser()

        let receivedFirstByte = false
        try {
          while (true) {
            const { done, value } = await readWithTimeout({
              read: () => reader.read(),
              cancel: (reason) => reader.cancel(reason),
              abort: abortStream,
            })
            if (done) {
              log.warn("sse", "stream ended")
              break
            }

            if (value && value.byteLength > 0) onActivity?.()

            if (!receivedFirstByte) {
              receivedFirstByte = true
              log.info("sse", "first byte received", `bytes=${value?.byteLength ?? 0}`)
            }

            for (const data of parser.push(decoder.decode(value, { stream: true }))) {
              try {
                yield JSON.parse(data)
              } catch (err) {
                log.warn("sse", "failed to parse event", {
                  length: data.length,
                  error: err instanceof Error ? err.message : String(err),
                })
              }
            }
          }
        } finally {
          signal?.removeEventListener("abort", abortStream)
          try {
            reader.releaseLock()
          } catch {
            // Some native stream implementations release the lock on abort.
          }
        }
      },
    },

    project: {
      list: () => request<Project[]>(config, "/project"),
      current: () => request<Project>(config, "/project/current"),
    },

    // Server-side filesystem browsing, scoped to this client's directory
    // (see ClientConfig.directory / x-opencode-directory header). Use
    // clientForDirectory(dir) to get a client rooted at a specific folder,
    // then list("." ) to enumerate its immediate children.
    file: {
      list: (params: { path?: string } = {}) => {
        const query = new URLSearchParams({ path: params.path ?? "." })
        return request<FileEntry[]>(config, `/file?${query.toString()}`)
      },
      read: (path: string) => {
        const query = new URLSearchParams({ path })
        return request<FileContent>(config, `/file/content?${query.toString()}`)
      },
      // Enumerate the server's filesystem roots (mounted drives, home dir)
      // to seed the directory browser's pinned top-level entries. Resolves
      // to null on servers that don't yet expose GET /file/roots (older
      // opencode builds) so callers fall back to manual path entry instead
      // of crashing; other errors propagate like any other request.
      roots: async (): Promise<FileRoot[] | null> => {
        try {
          return await request<FileRoot[]>(config, "/file/roots")
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) return null
          throw err
        }
      },
    },

    find: {
      files: (params: { query: string; type?: "file" | "directory"; limit?: number }) => {
        const query = new URLSearchParams({ query: params.query })
        if (params.type) query.set("type", params.type)
        if (params.limit) query.set("limit", String(params.limit))
        return request<string[]>(config, `/find/file?${query.toString()}`)
      },
    },

    vcs: {
      status: () => request<VcsStatus>(config, "/vcs"),
      diff: (params: { mode: "git" | "branch"; context?: number }, timeoutMs = VCS_DIFF_TIMEOUT_MS) => {
        const query = new URLSearchParams({ mode: params.mode })
        if (params.context !== undefined) query.set("context", String(params.context))
        return request<FileDiff[]>(config, `/vcs/diff?${query.toString()}`, {}, timeoutMs)
      },
    },

    path: {
      get: () =>
        request<{ home: string; state: string; config: string; worktree: string; directory: string }>(config, "/path"),
    },

    pty: {
      list: async () => {
        try {
          return unwrapPty(await request<PtyInfo[] | { data?: PtyInfo[] }>(config, "/api/pty" + (locationQuery() ? `?${locationQuery()}` : "")))
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error
          return unwrapPty(await request<PtyInfo[] | { data?: PtyInfo[] }>(config, `/pty${legacyQuery()}`))
        }
      },
      create: async (params: { title?: string; cwd?: string; command?: string; args?: string[] } = {}) =>
        ptyRequest<PtyInfo>(ptyPath("/pty"), `/pty${legacyQuery()}`, {
          method: "POST",
          body: JSON.stringify(params),
        }),
      remove: (ptyID: string) =>
        ptyRequest<boolean>(ptyPath(`/pty/${encodeURIComponent(ptyID)}`), `/pty/${encodeURIComponent(ptyID)}${legacyQuery()}`, {
          method: "DELETE",
        }),
      update: (ptyID: string, params: { title?: string; size?: { rows: number; cols: number } }) =>
        ptyRequest<PtyInfo>(ptyPath(`/pty/${encodeURIComponent(ptyID)}`), `/pty/${encodeURIComponent(ptyID)}${legacyQuery()}`, {
          method: "PUT",
          body: JSON.stringify(params),
        }),
      connectToken: async (ptyID: string) => {
        const headers = { ...createHeaders(config), "x-opencode-ticket": "1" }
        try {
          const result = await request<{ ticket: string } | { data?: { ticket: string } }>(
            config,
            `/api/pty/${encodeURIComponent(ptyID)}/connect-token${locationQuery() ? `?${locationQuery()}` : ""}`,
            { method: "POST", headers },
          )
          return { ...unwrapPty(result), api: true }
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error
          try {
            const result = await request<{ ticket: string } | { data?: { ticket: string } }>(
              config,
              `/pty/${encodeURIComponent(ptyID)}/connect-token${legacyQuery()}`,
              { method: "POST", headers },
            )
            return { ...unwrapPty(result), api: false }
          } catch (legacyError) {
            if (legacyError instanceof ApiError && legacyError.status === 404) return undefined
            throw legacyError
          }
        }
      },
      websocketUrl: (ptyID: string, cursor = 0, token?: PtyConnectToken) => {
        const path = token?.api ? `/api/pty/${encodeURIComponent(ptyID)}/connect` : `/pty/${encodeURIComponent(ptyID)}/connect`
        const query = new URLSearchParams()
        if (config.directory) query.set(token?.api ? "location[directory]" : "directory", config.directory)
        query.set("cursor", String(cursor))
        if (token?.ticket) query.set("ticket", token.ticket)
        else if (config.auth) {
          const credentials = btoa(unescape(encodeURIComponent(`${config.auth.username}:${config.auth.password}`)))
          query.set("auth_token", credentials)
        }
        const url = new URL(`${config.baseUrl}${path}`)
        url.search = query.toString()
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
        return url.toString()
      },
    },

    session: {
      // Prefer the GLOBAL experimental endpoint (all sessions across every
      // directory) so the Recent Sessions list works without the user first
      // picking a folder — a directory-less GET /session is directory-scoped
      // and returns [] on servers whose active dir has no sessions. Shaping
      // (roots filter, search, sort-by-updated, limit) happens client-side in
      // loadSessionList; we fetch /experimental/session with no query params
      // because the server applies `limit` before we can filter to roots.
      // Falls back to the legacy /session path only on 404 (older servers).
      list: (params?: { roots?: boolean; limit?: number; search?: string }): Promise<Session[]> =>
        loadSessionList(
          {
            getExperimental: async (): Promise<Session[] | null> => {
              const response = await fetchWithTimeout(`${config.baseUrl}/experimental/session`, {
                headers: createHeaders(config),
              })
              // Older servers lack this route — signal fallback to legacy /session.
              if (response.status === 404) return null
              if (!response.ok) {
                const body = await response.text()
                throw apiErrorFor(response.status, `API Error: ${response.status} - ${body}`)
              }
              return response.json()
            },
            getLegacy: (query) => request<Session[]>(config, `/session${query}`),
          },
          params,
        ),

      get: (sessionID: string) => request<Session>(config, `/session/${sessionID}`),

      create: (params?: { title?: string }) =>
        request<Session>(config, "/session", {
          method: "POST",
          body: JSON.stringify(params || {}),
        }),

      delete: (sessionID: string) => request<void>(config, `/session/${sessionID}`, { method: "DELETE" }),

      update: (sessionID: string, params: { title?: string; time?: { archived?: number } }) =>
        request<Session>(config, `/session/${sessionID}`, {
          method: "PATCH",
          body: JSON.stringify(params),
        }),

      fork: (sessionID: string, messageID?: string) =>
        request<Session>(config, `/session/${sessionID}/fork`, {
          method: "POST",
          body: JSON.stringify(messageID ? { messageID } : {}),
        }),

      share: (sessionID: string) =>
        request<Session>(config, `/session/${sessionID}/share`, { method: "POST" }),

      unshare: (sessionID: string) =>
        request<Session>(config, `/session/${sessionID}/share`, { method: "DELETE" }),

      summarize: (sessionID: string, params: { providerID: string; modelID: string }) =>
        request<boolean>(config, `/session/${sessionID}/summarize`, {
          method: "POST",
          body: JSON.stringify(params),
        }),

      messages: (sessionID: string, params?: { limit?: number }, timeoutMs = SESSION_MESSAGES_TIMEOUT_MS) => {
        const query = new URLSearchParams()
        if (params?.limit) query.set("limit", String(params.limit))
        const qs = query.toString()
        return request<MessageWithParts[]>(config, `/session/${sessionID}/message${qs ? `?${qs}` : ""}`, {}, timeoutMs)
      },

      // Sends a message and returns the response
      // Fire-and-forget async prompt - SSE events drive all real-time updates
      prompt: async (
        sessionID: string,
        params: {
          parts: PromptPartInput[]
          model?: { providerID: string; modelID: string }
          agent?: string
          variant?: string
        },
      ): Promise<void> => {
        const url = `${config.baseUrl}/session/${sessionID}/prompt_async`
        const headers = createHeaders(config)
        const body = JSON.stringify(params)
        const response = await fetchWithTimeout(url, {
          method: "POST",
          headers,
          body,
        })

        if (!response.ok) {
          const error = await response.text()
          throw apiErrorFor(response.status, `Failed to send message: ${response.status} - ${error}`)
        }
      },

      command: async (
        sessionID: string,
        params: {
          command: string
          arguments: string
          agent?: string
          model?: string
          variant?: string
          parts?: Array<{ type: "file"; mime: string; url: string; filename?: string }>
        },
      ): Promise<void> => {
        const url = `${config.baseUrl}/session/${sessionID}/command`
        const headers = createHeaders(config)

        const response = await fetchWithTimeout(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...params, sessionID }),
        })

        if (!response.ok) {
          const error = await response.text()
          throw new Error(`Failed to run command: ${response.status} - ${error}`)
        }
      },

      abort: (sessionID: string) => request<boolean>(config, `/session/${sessionID}/abort`, { method: "POST" }),

      diff: (sessionID: string, messageID?: string) => {
        const qs = messageID ? `?messageID=${messageID}` : ""
        return request<FileDiff[]>(config, `/session/${sessionID}/diff${qs}`)
      },

      // Marks messageID (and everything after it) as pending revert. The
      // underlying messages aren't deleted until the next prompt runs
      // cleanup, or the revert is undone with unrevert() below.
      revert: (sessionID: string, messageID: string, partID?: string) =>
        request<Session>(config, `/session/${sessionID}/revert`, {
          method: "POST",
          body: JSON.stringify(partID ? { messageID, partID } : { messageID }),
        }),

      unrevert: (sessionID: string) =>
        request<Session>(config, `/session/${sessionID}/unrevert`, {
          method: "POST",
        }),
    },

    permission: {
      list: () =>
        request<Array<{ id: string; sessionID: string; tool: string; input: unknown }>>(config, "/permission"),

      reply: (requestID: string, reply: "once" | "always" | "reject") =>
        request<boolean>(config, `/permission/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ reply }),
        }),
    },

    question: {
      list: () => request<Array<{ id: string; sessionID: string; questions: unknown[] }>>(config, "/question"),

      reply: (requestID: string, answers: string[][]) =>
        request<boolean>(config, `/question/${requestID}/reply`, {
          method: "POST",
          body: JSON.stringify({ answers }),
        }),

      reject: (requestID: string) =>
        request<boolean>(config, `/question/${requestID}/reject`, {
          method: "POST",
        }),
    },

    agent: {
      list: () => request<Agent[]>(config, "/agent"),
    },

    command: {
      list: () => request<Command[]>(config, "/command"),
    },

    provider: {
      list: () =>
        request<{
          all: Array<{
            id: string
            name: string
            models: Record<
              string,
              {
                id: string
                name: string
                attachment: boolean
                reasoning: boolean
                tool_call: boolean
                cost?: { input: number; output: number }
                limit: { context: number; output: number }
                status?: "alpha" | "beta" | "deprecated" | "active"
                variants?: Record<string, { reasoningEffort?: string }>
              }
            >
          }>
          default: Record<string, string>
          connected: string[]
        }>(config, "/provider"),
    },

    config: {
      get: () => request<unknown>(config, "/config"),
    },
  }
}

export type Client = ReturnType<typeof createClient>
