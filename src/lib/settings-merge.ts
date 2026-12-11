// Pure settings helpers extracted from stores/settings.ts so the clamp + the
// forward-compatible merge (the upgrade path: stored data from an older app
// version that predates a newer notification category) are unit-testable without
// pulling in zustand / native storage modules.

export function clampPageSize(size: number): number {
  if (!Number.isFinite(size)) return 25
  return Math.max(10, Math.min(200, Math.round(size)))
}

export function clampSessionPageSize(size: number): number {
  if (!Number.isFinite(size)) return 10
  return Math.max(5, Math.min(30, Math.round(size)))
}

export function clampProjectPageSize(size: number): number {
  if (!Number.isFinite(size)) return 5
  return Math.max(3, Math.min(20, Math.round(size)))
}

/**
 * Merge stored settings over defaults. Stored values win, but any top-level field
 * or notification category missing from storage falls back to its default — so a
 * user upgrading to a build with a new setting gets that setting's default rather
 * than `undefined`. Defaults are passed in to keep this module dependency-free.
 */
export function mergeStoredSettings<T extends { notifications: Record<string, boolean> }>(
  defaults: T,
  parsed: Partial<T>,
): T {
  return {
    ...defaults,
    ...parsed,
    notifications: { ...defaults.notifications, ...parsed.notifications },
  }
}

export function normalizeStoredSettings<T extends {
  pageSize: number
  sessionPageSize: number
  projectPageSize: number
  keepAlive: boolean
  notifications: Record<string, boolean>
  locale: string
}>(raw: string, defaults: T, isLocale: (value: unknown) => value is T["locale"]): T | null {
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const parsed = value as Record<string, unknown>
    const storedNotifications =
      parsed.notifications && typeof parsed.notifications === "object" && !Array.isArray(parsed.notifications)
        ? (parsed.notifications as Record<string, unknown>)
        : {}
    const notifications = Object.fromEntries(
      Object.entries(defaults.notifications).map(([category, fallback]) => [
        category,
        typeof storedNotifications[category] === "boolean" ? storedNotifications[category] : fallback,
      ]),
    ) as T["notifications"]
    const pageSize = typeof parsed.pageSize === "number" ? clampPageSize(parsed.pageSize) : defaults.pageSize
    const sessionPageSize =
      typeof parsed.sessionPageSize === "number" ? clampSessionPageSize(parsed.sessionPageSize) : defaults.sessionPageSize
    const projectPageSize =
      typeof parsed.projectPageSize === "number" ? clampProjectPageSize(parsed.projectPageSize) : defaults.projectPageSize
    const keepAlive = typeof parsed.keepAlive === "boolean" ? parsed.keepAlive : defaults.keepAlive
    const locale = isLocale(parsed.locale) ? parsed.locale : defaults.locale

    return { ...defaults, pageSize, sessionPageSize, projectPageSize, keepAlive, notifications, locale }
  } catch {
    return null
  }
}

export type ChatDisplayMode = "full" | "compact" | "messages"

const CHAT_DISPLAY_MODES: readonly ChatDisplayMode[] = ["full", "compact", "messages"]

export interface ChatDisplayResolution {
  chatDisplayMode: ChatDisplayMode
  chatDisplayHintSeen: boolean
  /** True when load() must write the resolved values back immediately. */
  persistNow: boolean
}

/**
 * Dual default for the chat display mode (issue #320, PRD §4): one DEFAULTS
 * object cannot yield two defaults through the merge, so load() resolves the
 * mode explicitly from what was stored:
 * - no stored settings at all (fresh install) -> "compact", hint already
 *   seen (fresh installs never see the hint), persisted immediately;
 * - stored settings without a valid chatDisplayMode key (existing install
 *   upgrading) -> "full" (no surprise change) with the one-time hint armed
 *   (chatDisplayHintSeen = false), both persisted immediately so the armed
 *   state survives an unrelated settings write before the first session open;
 * - a stored chatDisplayMode -> that value wins; the hint shows only when a
 *   stored chatDisplayHintSeen === false armed it.
 */
export function resolveChatDisplay(
  parsed: { chatDisplayMode?: unknown; chatDisplayHintSeen?: unknown } | null,
): ChatDisplayResolution {
  if (parsed === null) {
    return { chatDisplayMode: "compact", chatDisplayHintSeen: true, persistNow: true }
  }
  const stored = parsed.chatDisplayMode
  if (typeof stored === "string" && (CHAT_DISPLAY_MODES as readonly string[]).includes(stored)) {
    return {
      chatDisplayMode: stored as ChatDisplayMode,
      chatDisplayHintSeen: parsed.chatDisplayHintSeen !== false,
      persistNow: false,
    }
  }
  return { chatDisplayMode: "full", chatDisplayHintSeen: false, persistNow: true }
}
