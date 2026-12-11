import { test } from "node:test"
import assert from "node:assert/strict"
import {
  clampPageSize,
  clampProjectPageSize,
  clampSessionPageSize,
  mergeStoredSettings,
  normalizeStoredSettings,
  resolveChatDisplay,
} from "./settings-merge.ts"
import { isLocalePreference } from "./i18n/locale-resolve.ts"

const DEFAULTS = {
  pageSize: 25,
  sessionPageSize: 10,
  projectPageSize: 5,
  keepAlive: false,
  notifications: { idle: true, error: true, permission: false },
  locale: "system" as const,
  showMessageTimestamps: false,
}

test("clampPageSize keeps in-range values unchanged", () => {
  assert.equal(clampPageSize(25), 25)
  assert.equal(clampPageSize(10), 10)
  assert.equal(clampPageSize(200), 200)
})

test("clampPageSize floors below 10 and caps above 200", () => {
  assert.equal(clampPageSize(0), 10)
  assert.equal(clampPageSize(-5), 10)
  assert.equal(clampPageSize(9), 10)
  assert.equal(clampPageSize(201), 200)
  assert.equal(clampPageSize(99999), 200)
  assert.equal(clampPageSize(Number.NaN), 25)
})

test("clampSessionPageSize enforces the 5 to 30 range", () => {
  assert.equal(clampSessionPageSize(5), 5)
  assert.equal(clampSessionPageSize(30), 30)
  assert.equal(clampSessionPageSize(4), 5)
  assert.equal(clampSessionPageSize(31), 30)
  assert.equal(clampSessionPageSize(Number.NaN), 10)
})

test("clampProjectPageSize enforces the 3 to 20 range", () => {
  assert.equal(clampProjectPageSize(3), 3)
  assert.equal(clampProjectPageSize(20), 20)
  assert.equal(clampProjectPageSize(2), 3)
  assert.equal(clampProjectPageSize(21), 20)
  assert.equal(clampProjectPageSize(Number.NaN), 5)
})

test("normalizeStoredSettings rejects malformed and non-object JSON", () => {
  assert.equal(normalizeStoredSettings("not json", DEFAULTS, isLocalePreference), null)
  assert.equal(normalizeStoredSettings("[]", DEFAULTS, isLocalePreference), null)
  assert.equal(normalizeStoredSettings("null", DEFAULTS, isLocalePreference), null)
})

test("normalizeStoredSettings validates page size, locale, categories and booleans", () => {
  const normalized = normalizeStoredSettings(
    JSON.stringify({
      pageSize: 999,
      sessionPageSize: 99,
      projectPageSize: 99,
      keepAlive: "yes",
      locale: "future-locale",
      notifications: { idle: false, error: "yes", unknown: true },
    }),
    DEFAULTS,
    isLocalePreference,
  )

  assert.deepEqual(normalized, {
    pageSize: 200,
    sessionPageSize: 30,
    projectPageSize: 20,
    keepAlive: false,
    locale: "system",
    showMessageTimestamps: false,
    notifications: { idle: false, error: true, permission: false },
  })
})

test("empty stored settings yield the defaults", () => {
  assert.deepEqual(mergeStoredSettings(DEFAULTS, {}), DEFAULTS)
})

test("stored values override defaults", () => {
  const merged = mergeStoredSettings(DEFAULTS, { pageSize: 50, showMessageTimestamps: true })
  assert.equal(merged.pageSize, 50)
  assert.equal(merged.showMessageTimestamps, true)
  assert.deepEqual(merged.notifications, DEFAULTS.notifications)
})

test("settings from before message timestamps default the new preference to off", () => {
  const merged = mergeStoredSettings(DEFAULTS, { pageSize: 50 })
  assert.equal(merged.showMessageTimestamps, false)
})

test("upgrade path: a category missing from storage gets its default", () => {
  // Stored data predates the "permission" category — it must come back as the default (false),
  // not undefined, while the user's stored choices are preserved.
  const merged = mergeStoredSettings(DEFAULTS, { notifications: { idle: false, error: true } })
  assert.equal(merged.notifications.idle, false) // user's stored choice kept
  assert.equal(merged.notifications.error, true)
  assert.equal(merged.notifications.permission, false) // new category -> default
  assert.equal("permission" in merged.notifications, true)
})

test("does not mutate the inputs", () => {
  const defaults = { pageSize: 25, sessionPageSize: 10, projectPageSize: 5, keepAlive: false, notifications: { a: true } }
  const parsed = { notifications: { a: false } }
  const merged = mergeStoredSettings(defaults, parsed)
  assert.equal(defaults.notifications.a, true) // untouched
  assert.equal(parsed.notifications.a, false) // untouched
  assert.equal(merged.notifications.a, false)
  assert.notEqual(merged.notifications, defaults.notifications)
})

// Chat display dual default (issue #320, AC6): the three load() branches.
// The store itself pulls in zustand/expo-secure-store, so the branch logic
// lives in resolveChatDisplay and is tested here, like the merge above.

test("AC6a: no stored settings -> Compact, persisted on first load, no hint", () => {
  const resolved = resolveChatDisplay(null)
  assert.equal(resolved.chatDisplayMode, "compact")
  assert.equal(resolved.persistNow, true)
  // Fresh installs never see the one-time hint.
  assert.equal(resolved.chatDisplayHintSeen, true)
})

test("AC6b: stored settings without chatDisplayMode -> Full, hint armed, persisted immediately", () => {
  const resolved = resolveChatDisplay({ pageSize: 50 })
  assert.equal(resolved.chatDisplayMode, "full")
  assert.equal(resolved.chatDisplayHintSeen, false) // hint armed
  assert.equal(resolved.persistNow, true)
})

test("AC6c: stored chatDisplayMode wins", () => {
  for (const mode of ["full", "compact", "messages"] as const) {
    const resolved = resolveChatDisplay({ chatDisplayMode: mode })
    assert.equal(resolved.chatDisplayMode, mode)
    assert.equal(resolved.persistNow, false)
  }
})

test("armed hint survives reload: stored full + hintSeen=false stays armed", () => {
  // The upgrade branch persisted full + hintSeen=false; if the app restarts
  // before the first session open, the hint must still show.
  const resolved = resolveChatDisplay({ chatDisplayMode: "full", chatDisplayHintSeen: false })
  assert.equal(resolved.chatDisplayMode, "full")
  assert.equal(resolved.chatDisplayHintSeen, false)
})

test("dismissed hint stays dismissed across reload", () => {
  const resolved = resolveChatDisplay({ chatDisplayMode: "compact", chatDisplayHintSeen: true })
  assert.equal(resolved.chatDisplayHintSeen, true)
})

test("an invalid stored chatDisplayMode falls back to the upgrade branch", () => {
  const resolved = resolveChatDisplay({ chatDisplayMode: "banana" })
  assert.equal(resolved.chatDisplayMode, "full")
  assert.equal(resolved.chatDisplayHintSeen, false)
  assert.equal(resolved.persistNow, true)
})
