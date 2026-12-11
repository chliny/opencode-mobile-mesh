import { useEffect, useRef, useState } from "react"
import { Stack, router } from "expo-router"
import { StatusBar } from "expo-status-bar"
import { useColorScheme, View, ActivityIndicator, AppState } from "react-native"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { GestureHandlerRootView } from "react-native-gesture-handler"
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet"
import { I18nextProvider, useTranslation } from "react-i18next"
import i18n from "../src/lib/i18n/config"
import { useAuth } from "../src/stores/auth"
import { useConnections } from "../src/stores/connections"
import { useEvents } from "../src/stores/events"
import { useCatalog } from "../src/stores/catalog"
import { useSessions } from "../src/stores/sessions"
import { useSettings } from "../src/stores/settings"
import { AuthGate } from "../src/components/AuthGate"
import { ErrorBoundary } from "../src/components/ErrorBoundary"
import { TelemetryConsentModal } from "../src/components/TelemetryConsentModal"
import * as notifications from "../src/lib/notifications"
import { addBreadcrumb, wrap } from "../src/lib/sentry"
import { loadTelemetryConsent, setTelemetryConsent } from "../src/lib/telemetry"
import { initAnalytics, trackAppOpened } from "../src/lib/analytics"
import { LIVENESS_TIMEOUT_MS, shouldReconnectOnResume } from "../src/lib/sse-liveness"
import { embeddedZeroTier } from "@opencode-ai/zerotier"
import { embeddedTailscale } from "@opencode-ai/tailscale"

const queryClient = new QueryClient()

function RootLayout() {
  const colorScheme = useColorScheme()
  const isDark = colorScheme === "dark"
  const { t } = useTranslation()

  const { initialize: initAuth, isLoading: authLoading } = useAuth()
  const { loadConnections, isLoading: connectionsLoading, clientBase, routeStatus } = useConnections()
  const sseStarted = useRef(false)
  const notifPermissionRequested = useRef(false)
  const backgroundAt = useRef<number | null>(null)

  // Telemetry consent state: null = loading, 'unknown' = show modal, else decided
  const [consentState, setConsentState] = useState<"loading" | "unknown" | "decided">("loading")

  useEffect(() => {
    initAuth()
    loadConnections()
    useSettings.getState().load()

    // Connect notification preferences to the notification module
    notifications.configure(() => useSettings.getState().notifications)

    // Navigate to session when user taps a notification. Connection-drop
    // notifications carry no sessionId (they aren't about a session) — route
    // to the home tab instead of "/session/" (an empty, dead-end route).
    const unsubNotifications = notifications.onTap((data) => {
      if (data.sessionId) router.push(`/session/${data.sessionId}`)
      else router.push("/")
    })

    // Load telemetry consent — initialise Sentry only if previously granted
    loadTelemetryConsent()
      .then((state) => {
        if (state === "granted") {
          import("../src/lib/sentry").then(({ initSentry }) => {
            initSentry()
            addBreadcrumb({ category: "app.lifecycle", message: "app started" })
          })
          initAnalytics()
          trackAppOpened()
          setConsentState("decided")
        } else if (state === "denied") {
          addBreadcrumb({ category: "app.lifecycle", message: "app started (telemetry off)" })
          setConsentState("decided")
        } else {
          setConsentState("unknown")
        }
      })
      .catch(() => {
        // SecureStore unavailable — show modal so user can decide
        setConsentState("unknown")
      })

    return unsubNotifications
  }, [])

  // Re-arm the biometric app-lock when the app leaves the foreground. Without
  // this, "Require Biometric to Open" is bypassable: authenticate() sets
  // isAuthenticated=true once at cold start and nothing ever resets it, so the
  // app stays unlocked for the whole JS-process lifetime — anyone with brief
  // physical access can reopen a backgrounded app straight into session
  // history and connection details. lock() flips isAuthenticated back to false
  // so AuthGate shows the lock screen (and re-prompts) on next foreground.
  // Fire on "background" only (not the transient "inactive" that the biometric
  // prompt / app switcher / control center produce) to avoid spurious re-locks.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background" && useAuth.getState().settings.requireBiometric) {
        useAuth.getState().lock()
      }
    })
    return () => sub.remove()
  }, [])

  // Re-establish the selected transport while the app is in use. ZeroTier
  // profiles always keep the SDK/SSE client on the app-local libzt relay;
  // foreground and periodic retries also pick up controller authorization.
  useEffect(() => {
    const refreshRoute = (forceRestart = false) => {
      // A queued periodic refresh may run as Android resumes the JS runtime.
      // Do not let it suppress the long-background repair: it can reuse a
      // stale relay and leave SSE waiting for its liveness timeout.
      if (forceRestart || useConnections.getState().routeStatus !== "checking") {
        const active = useConnections.getState().activeConnection
        void useConnections.getState().refreshActiveRoute(forceRestart && Boolean(active?.zerotier))
      }
    }
    const timer = setInterval(refreshRoute, 30_000)
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") {
        backgroundAt.current = Date.now()
        const active = useConnections.getState().activeConnection
        if (useSettings.getState().keepAlive && active?.zerotier) {
          void embeddedZeroTier.startKeepAlive().catch(() => undefined)
        }
        if (useSettings.getState().keepAlive && active?.tailscale) {
          void embeddedTailscale.startKeepAlive().catch(() => undefined)
        }
        return
      }
      if (next !== "active") return
      const active = useConnections.getState().activeConnection
      if (active?.zerotier) void embeddedZeroTier.stopKeepAlive()
      if (active?.tailscale) void embeddedTailscale.stopKeepAlive()
      const events = useEvents.getState()
      const backgroundedFor = backgroundAt.current ? Date.now() - backgroundAt.current : 0
      backgroundAt.current = null
      // A live or already-starting SSE stream has a usable relay. Only repair
      // an idle ZeroTier stream here, unless Android may have suspended the
      // relay during a long background period. Rebuild after the liveness
      // window because a stale live flag otherwise suppresses resume repair.
      const forceRestart = Boolean(
        active?.zerotier &&
          (events.transport === "idle" || backgroundedFor >= LIVENESS_TIMEOUT_MS),
      )
      refreshRoute(forceRestart)
    })
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [])

  // Android freezes JS timers and usually drops the SSE socket while the app
  // sits in the background (Doze/app standby), and the server may close idle
  // streams too. On return to foreground, re-establish the stream immediately
  // instead of waiting out the reconnect backoff (whose timers were frozen),
  // and resync messages/permissions missed while away. reconnectNow() is
  // idempotent, so an "active" fired by a transient "inactive" (biometric
  // prompt, app switcher) is harmless.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active" && sseStarted.current) {
        useEvents.getState().reconnectNow()
      }
    })
    return () => sub.remove()
  }, [])

  // Connect/disconnect SSE when the actual transport changes. Do not depend on
  // the client object itself: route refreshes may recreate an equivalent SDK
  // client for the same relay URL, and the effect cleanup would otherwise
  // disconnect a live SSE stream during navigation or background refresh.
  useEffect(() => {
    const transportUrl = clientBase?.baseUrl || null
    if (transportUrl && !sseStarted.current) {
      sseStarted.current = true
      useCatalog.getState().load()
      // App-local relays become ready after the session tab's initial focus
      // load. Refresh here once the client exists so that early empty request
      // cannot leave a newly connected ZeroTier profile with a blank list.
      void useSessions.getState().loadSessions()
      // Request OS notification permission once we have a live connection —
      // the in-context moment the user will start running agent tasks they'll
      // want to be pinged about. Previously this was only ever requested when
      // a user manually toggled a notification switch off→on in Settings; since
      // most categories default on, that path never fired for typical users
      // and send() silently no-op'd on every notification (permission stayed
      // "undetermined"). setup() is idempotent — it won't re-prompt once the
      // OS has a decision — so the ref just avoids redundant calls per session.
      if (!notifPermissionRequested.current) {
        notifPermissionRequested.current = true
        void notifications.setup()
      }
    }
    if (transportUrl) {
      // A relay rebuild changes its ephemeral localhost port. Abort an SSE
      // attempt still targeting the old listener instead of waiting for its
      // retry delay to reach the new transport.
      useEvents.getState().connect()
    } else if (sseStarted.current) {
      sseStarted.current = false
      useEvents.getState().disconnect()
    }
  }, [clientBase?.baseUrl])

  // A catalog request can fail while the transport is still coming online.
  // Route refreshes transition through "checking" even when they reuse the
  // same client, so reload the catalog whenever that transport becomes ready.
  useEffect(() => {
    if (routeStatus === "lan" || routeStatus === "zerotier" || routeStatus === "tailscale") {
      void useCatalog.getState().load()
    }
  }, [routeStatus])

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next !== "active") return
      const events = useEvents.getState()
      // EventsState exposes the transport, not the internal attempt flag:
      // "connecting" is exactly the in-flight attempt.
      if (!shouldReconnectOnResume({ transport: events.transport, attemptInFlight: events.transport === "connecting" })) return
      if (useConnections.getState().routeStatus === "checking") return
      if (!useConnections.getState().client) return
      events.connect()
    })
    return () => sub.remove()
  }, [])

  // This is a process-level stream. Do not put its cleanup in the effect
  // above: React runs dependency cleanup before every re-run, and a client
  // object/state refresh must not tear down an otherwise unchanged SSE stream.
  useEffect(() => {
    return () => {
      if (sseStarted.current) {
        sseStarted.current = false
        useEvents.getState().disconnect()
      }
    }
  }, [])

  const isLoading = authLoading || connectionsLoading || consentState === "loading"

  if (isLoading) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          backgroundColor: isDark ? "#0a0a0a" : "#ffffff",
        }}
      >
        <ActivityIndicator size="large" color={isDark ? "#ffffff" : "#0a0a0a"} />
      </View>
    )
  }

  return (
    <ErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <BottomSheetModalProvider>
            <QueryClientProvider client={queryClient}>
              <AuthGate>
                <Stack
                  screenOptions={{
                    headerStyle: {
                      backgroundColor: isDark ? "#0a0a0a" : "#ffffff",
                    },
                    headerTintColor: isDark ? "#ffffff" : "#0a0a0a",
                    contentStyle: {
                      backgroundColor: isDark ? "#0a0a0a" : "#ffffff",
                    },
                  }}
                >
                  <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
                  <Stack.Screen name="content-viewer" options={{ headerShown: false, presentation: "card" }} />
                  <Stack.Screen name="session-files" options={{ title: t("files.title"), presentation: "card" }} />
                  <Stack.Screen name="session-file" options={{ title: t("files.fileTitle"), presentation: "card" }} />
                  <Stack.Screen
                    name="session/[id]"
                    options={{
                      title: t("session.titleFallback"),
                      presentation: "card",
                    }}
                  />
                  <Stack.Screen
                    name="connection/add"
                    options={{
                      title: t("nav.addConnectionTitle"),
                      presentation: "modal",
                    }}
                  />
                  <Stack.Screen
                    name="connection/[id]"
                    options={{
                      title: t("nav.editConnectionTitle"),
                      presentation: "modal",
                    }}
                  />
                </Stack>
                <StatusBar style={isDark ? "light" : "dark"} />
              </AuthGate>
            </QueryClientProvider>
          </BottomSheetModalProvider>
        </GestureHandlerRootView>
        {/* Telemetry consent modal — shown once on first launch */}
        <TelemetryConsentModal
          visible={consentState === "unknown"}
          onAllow={async () => {
            await setTelemetryConsent(true)
            setConsentState("decided")
          }}
          onDecline={async () => {
            await setTelemetryConsent(false)
            setConsentState("decided")
          }}
        />
      </I18nextProvider>
    </ErrorBoundary>
  )
}

export default wrap(RootLayout)
