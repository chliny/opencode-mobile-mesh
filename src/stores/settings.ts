import { create } from "zustand"
import * as SecureStore from "expo-secure-store"
import AsyncStorage from "@react-native-async-storage/async-storage"
import { type Category, defaultPreferences } from "../lib/notifications"
import { clampPageSize, clampProjectPageSize, clampSessionPageSize, mergeStoredSettings, normalizeStoredSettings, resolveChatDisplay, type ChatDisplayMode } from "../lib/settings-merge"
import { setAppLocale } from "../lib/i18n/config"
import { isLocalePreference, type LocalePreference } from "../lib/i18n/locale-resolve"
import { loadMigratedSettings } from "../lib/settings-storage"
import { log } from "../lib/logbuffer"
import { AnalyticsEvent, track } from "../lib/analytics"

export const SETTINGS_KEY = "opencode_settings"

interface Settings {
  pageSize: number
  sessionPageSize: number
  projectPageSize: number
  keepAlive: boolean
  notifications: Record<Category, boolean>
  locale: LocalePreference
  chatDisplayMode: ChatDisplayMode
  chatDisplayHintSeen: boolean
  showMessageTimestamps: boolean
}

// chatDisplayMode "compact" here serves the fresh-install path; the explicit
// load() branch (resolveChatDisplay) overrides it to "full" for upgrading
// installs — one DEFAULTS object cannot produce both defaults (issue #320).
const DEFAULTS: Settings = {
  pageSize: 25,
  sessionPageSize: 10,
  projectPageSize: 5,
  keepAlive: false,
  notifications: { ...defaultPreferences },
  locale: "system",
  chatDisplayMode: "compact",
  chatDisplayHintSeen: true,
  showMessageTimestamps: false,
}

interface SettingsState extends Settings {
  loaded: boolean
  load: () => Promise<void>
  setPageSize: (size: number) => Promise<void>
  setSessionPageSize: (size: number) => Promise<void>
  setProjectPageSize: (size: number) => Promise<void>
  setKeepAlive: (enabled: boolean) => Promise<void>
  setNotification: (category: Category, enabled: boolean) => Promise<void>
  setLocale: (locale: LocalePreference) => Promise<void>
  setChatDisplayMode: (mode: ChatDisplayMode) => Promise<void>
  dismissChatDisplayHint: () => Promise<void>
  setShowMessageTimestamps: (show: boolean) => Promise<void>
}

function snapshot(get: () => SettingsState): Settings {
  return {
    pageSize: get().pageSize,
    sessionPageSize: get().sessionPageSize,
    projectPageSize: get().projectPageSize,
    keepAlive: get().keepAlive,
    notifications: get().notifications,
    locale: get().locale,
    chatDisplayMode: get().chatDisplayMode,
    chatDisplayHintSeen: get().chatDisplayHintSeen,
    showMessageTimestamps: get().showMessageTimestamps,
  }
}

async function persist(settings: Settings) {
  await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
}

const settingsStorage = {
  readCurrent: () => AsyncStorage.getItem(SETTINGS_KEY),
  readLegacy: () => SecureStore.getItemAsync(SETTINGS_KEY),
  writeCurrent: (value: string) => AsyncStorage.setItem(SETTINGS_KEY, value),
  deleteLegacy: () => SecureStore.deleteItemAsync(SETTINGS_KEY),
  normalize: (raw: string) => normalizeStoredSettings(raw, DEFAULTS, isLocalePreference),
}

let loadPromise: Promise<void> | null = null
let writeQueue = Promise.resolve()

function enqueuePersist(settings: Settings): Promise<void> {
  const next = writeQueue.then(() => persist(settings))
  writeQueue = next.catch(() => undefined)
  return next
}

export const useSettings = create<SettingsState>((set, get) => ({
  ...DEFAULTS,
  loaded: false,

  load: async () => {
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        // Migration-aware read (AsyncStorage current, SecureStore legacy).
        const settings = await loadMigratedSettings(settingsStorage)
        if (settings) {
          // Merge stored settings with defaults so new fields/categories get
          // their default, then apply the chat display dual default (#320):
          // fresh installs get Compact, upgrading installs keep Full with the
          // one-time hint armed.
          const merged = mergeStoredSettings(DEFAULTS, settings)
          const resolved = resolveChatDisplay(settings)
          merged.chatDisplayMode = resolved.chatDisplayMode
          merged.chatDisplayHintSeen = resolved.chatDisplayHintSeen
          set({ ...merged, loaded: true })
          setAppLocale(merged.locale)
          if (resolved.persistNow) await persist(merged)
          return
        }
      } catch (error) {
        log.warn("settings", "failed to load preferences", String(error))
      }
      // No stored settings at all: fresh install -> Compact (DEFAULTS),
      // persisted immediately so the choice is stable and visible in Settings.
      set({ loaded: true })
      await persist(snapshot(get))
    })()
    return loadPromise
  },

  setPageSize: async (size) => {
    await get().load()
    const clamped = clampPageSize(size)
    const next = { ...snapshot(get), pageSize: clamped }
    set(next)
    await enqueuePersist(next)
  },

  setSessionPageSize: async (size) => {
    await get().load()
    const next = { ...snapshot(get), sessionPageSize: clampSessionPageSize(size) }
    set(next)
    await enqueuePersist(next)
  },

  setProjectPageSize: async (size) => {
    await get().load()
    const next = { ...snapshot(get), projectPageSize: clampProjectPageSize(size) }
    set(next)
    await enqueuePersist(next)
  },

  setKeepAlive: async (enabled) => {
    await get().load()
    const next = { ...snapshot(get), keepAlive: enabled }
    set(next)
    await enqueuePersist(next)
  },

  setNotification: async (category, enabled) => {
    await get().load()
    const notifications = { ...get().notifications, [category]: enabled }
    const next = { ...snapshot(get), notifications }
    set(next)
    await enqueuePersist(next)
  },

  setLocale: async (locale) => {
    await get().load()
    const next = { ...snapshot(get), locale }
    set(next)
    setAppLocale(locale) // applies immediately
    await enqueuePersist(next)
  },

  setChatDisplayMode: async (mode) => {
    const from = get().chatDisplayMode
    set({ chatDisplayMode: mode })
    await persist({ ...snapshot(get), chatDisplayMode: mode })
    if (from !== mode) track(AnalyticsEvent.ChatDisplayModeChanged, { from, to: mode })
  },

  dismissChatDisplayHint: async () => {
    if (get().chatDisplayHintSeen) return
    set({ chatDisplayHintSeen: true })
    await persist({ ...snapshot(get), chatDisplayHintSeen: true })
  },

  setShowMessageTimestamps: async (showMessageTimestamps) => {
    set({ showMessageTimestamps })
    await persist({ ...snapshot(get), showMessageTimestamps })
  },
}))
