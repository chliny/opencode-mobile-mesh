import { create } from "zustand"
import * as SecureStore from "expo-secure-store"
import * as Crypto from "expo-crypto"
import type { ServerConnection, ConnectionType } from "../lib/types"
import { createClient, probeServer, type Client, type Project } from "../lib/sdk"
import type { ServerApi } from "../lib/api-detect"
import { addBreadcrumb } from "../lib/sentry"
import { AnalyticsEvent, classifyConnectionError, track, type ConnectionTestSource } from "../lib/analytics"
import { buildAuth } from "../lib/auth"
import { resolveDirectory } from "../lib/directory-path"
import { embeddedZeroTier } from "@opencode-ai/zerotier"
import { embeddedTailscale } from "@opencode-ai/tailscale"
import { parseZeroTierTarget, relayBaseUrl } from "../lib/zerotier-routing"
import { parseTailscaleTarget, relayBaseUrl as tailscaleRelayBaseUrl } from "../lib/tailscale-routing"
import i18n from "../lib/i18n/config"
import { log } from "../lib/logbuffer"

const CONNECTIONS_KEY = "opencode_connections"
const PASSWORDS_PREFIX = "opencode_password_"
const RECENT_DIRS_KEY = "opencode_recent_dirs"
const MAX_RECENT_DIRS = 10
// A bad IP (unreachable host, wrong port) otherwise hangs for the full 30s
// general request timeout before the user sees a "connection failed" error —
// a first-run bounce driver. The interactive connect flow can afford to fail
// faster since a real server responds to /global/health in well under a
// second; this does NOT affect the timeout used for real session traffic.
// libzt's supported Java socket API uses a 30-second connect timeout. Keep the
// health probe alive long enough for the relay to report its native error
// instead of returning an unrelated localhost timeout first.
const CONNECTION_TEST_TIMEOUT_MS = 40_000

let routeGeneration = 0
let routeRefreshQueue = Promise.resolve()
let zeroTierNetworkAvailable: boolean | null = null
let tailscaleNetworkAvailable: boolean | null = null
let embeddedRoute: "zerotier" | "tailscale" | null = null

// Cached auth so we can create directory-scoped clients without async SecureStore lookups
interface ClientBase {
  baseUrl: string
  auth?: { username: string; password: string }
  api?: ServerApi
}

interface ConnectionsState {
  connections: ServerConnection[]
  activeConnection: ServerConnection | null
  client: Client | null
  clientBase: ClientBase | null
  currentProject: Project | null
  serverHome: string | null // Home directory on the server machine (for ~ expansion)
  serverDirectory: string | null // Effective default directory on the server
  recentDirectories: string[]
  isLoading: boolean
  error: string | null
  routeStatus: "idle" | "checking" | "lan" | "zerotier" | "tailscale" | "error"
  routeError: string | null

  // Actions
  loadConnections: () => Promise<void>
  addConnection: (connection: Omit<ServerConnection, "id">, password?: string) => Promise<void>
  removeConnection: (id: string) => Promise<void>
  setActiveConnection: (id: string) => Promise<void>
  // `source` distinguishes the activation funnel (onboarding) from the edit
  // screen's Test button (edit_test) in analytics.
  testConnection: (
    connection: ServerConnection,
    source: ConnectionTestSource,
    password?: string,
  ) => Promise<{ ok: boolean; api?: ServerApi; serverVersion?: string; error?: string; loginUrl?: string }>
  updateConnection: (id: string, updates: Partial<ServerConnection>, password?: string) => Promise<void>
  refreshProject: () => Promise<void>
  // Create a one-off client pointing at a specific directory (for cross-project operations).
  // Pass undefined to get a directory-less client that queries the server without project scope.
  clientForDirectory: (directory?: string) => Client | null
  // Switch the active connection's directory and reload
  switchDirectory: (directory?: string) => Promise<void>
  // Record a directory as recently used
  addRecentDirectory: (directory: string) => Promise<void>
  // Re-establish the active transport. ZeroTier profiles always use the
  // embedded libzt relay; stale concurrent attempts are ignored.
  refreshActiveRoute: (forceRestart?: boolean) => Promise<void>
}

function generateId(): string {
  return Crypto.randomUUID().replace(/-/g, "").slice(0, 16)
}

function buildClient(
  url: string,
  directory?: string,
  auth?: { username: string; password: string },
  api?: ServerApi,
): { client: Client; base: ClientBase } {
  const base: ClientBase = { baseUrl: url, auth, api }
  const client = createClient({ baseUrl: url, directory, auth, api })
  return { client, base }
}

async function resolveConnectionRoute(
  connection: ServerConnection,
  forceRestart = false,
): Promise<{ baseUrl: string; route: "lan" | "zerotier" | "tailscale" }> {
  if (!connection.zerotier && !connection.tailscale) return { baseUrl: connection.url, route: "lan" }

  if (connection.tailscale) {
    const target = parseTailscaleTarget(connection.url)
    // Keep the pre-save test and persisted profile on the same node identity.
    const profileId = `ts-${(connection.tailscale.hostname || target.host).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 50)}`
    const result = await embeddedTailscale.start({
      profileId,
      remoteHost: target.host.replace(/^\[|\]$/g, ""),
      remotePort: target.port,
      hostname: connection.tailscale.hostname,
    })
    // Track the engine as soon as it starts, not only when the route becomes
    // ready: a needs_login/config error still leaves the native node running.
    embeddedRoute = "tailscale"
    if (result.state === "needs_login" && result.loginUrl) {
      throw new Error(`Tailscale login required: ${result.loginUrl}`)
    }
    if (result.state !== "ready" || !result.baseUrl) {
      throw new Error(result.error || "Embedded Tailscale did not become ready")
    }
    return { baseUrl: tailscaleRelayBaseUrl(result.baseUrl, target), route: "tailscale" }
  }

  const target = parseZeroTierTarget({ networkId: connection.zerotier!.networkId, url: connection.url })
  const normalizedNetworkId = connection.zerotier!.networkId.trim().toLowerCase()
  // Stable across "test" and "save" so the node authorized during the test
  // remains the same identity after the connection receives its database ID.
  const profileId = `zt-${normalizedNetworkId}-${connection.zerotier!.planet?.id.slice(0, 16) || "default"}`
  const result = await embeddedZeroTier.start({
    profileId,
    networkId: normalizedNetworkId,
    remoteHost: target.host.replace(/^\[|\]$/g, ""),
    remotePort: target.port,
    planetId: connection.zerotier!.planet?.id,
    forceRestart,
  })
  // Same as Tailscale: the native node is already up before the state checks,
  // so a pending/error state must still be tracked (and stopped later).
  embeddedRoute = "zerotier"
  if (result.state === "waiting_for_configuration") {
    throw new Error(
      i18n.t("connection.zerotier.configurationPending", {
        nodeId: result.nodeId || "unknown",
        networkId: normalizedNetworkId,
      }),
    )
  }
  if (result.state === "configuration_incomplete") {
    throw new Error(
      i18n.t("connection.zerotier.configurationIncomplete", {
        nodeId: result.nodeId || "unknown",
        networkId: normalizedNetworkId,
      }),
    )
  }
  if (result.state === "awaiting_authorization") {
    throw new Error(
      i18n.t("connection.zerotier.authorizationRequired", {
        nodeId: result.nodeId || "unknown",
        networkId: normalizedNetworkId,
      }),
    )
  }
  if (result.state !== "ready" || !result.baseUrl) {
    throw new Error(result.error || "Embedded ZeroTier did not become ready")
  }
  return { baseUrl: relayBaseUrl(result.baseUrl, target), route: "zerotier" }
}

// Stop the embedded engine that is actually running and clear the tracker, so
// a later refresh neither waits on nor skips the wrong technology.
function stopEmbeddedRelay(route: "zerotier" | "tailscale"): Promise<unknown> {
  embeddedRoute = null
  return route === "zerotier" ? embeddedZeroTier.stop() : embeddedTailscale.stop()
}

// Decide which transport a connection needs. A recorded probe is reused; a
// connection saved before this existed (or saved while the server was down) is
// probed once here and the answer is written back onto the stored record. When
// the probe cannot classify the server we keep the previous behaviour (v2)
// instead of refusing to load a connection the user can still see and edit.
// `baseUrl` overrides the stored URL for VPN connections, whose real endpoint
// is the app-local relay resolved by resolveConnectionRoute().
async function resolveApi(
  connection: ServerConnection,
  auth?: { username: string; password: string },
  baseUrl = connection.url,
): Promise<{ api?: ServerApi; resolved: boolean }> {
  if (connection.api) return { api: connection.api, resolved: false }
  try {
    const identity = await probeServer({ baseUrl, directory: connection.directory, auth })
    connection.api = identity.api
    connection.serverVersion = identity.version
    return { api: identity.api, resolved: true }
  } catch {
    return { api: undefined, resolved: false }
  }
}

// Fetch /project/current + /path AFTER the client is published to the store,
// so the SSE stream (which keys off `client` appearing) is not serialized
// behind two metadata requests it doesn't need (#189). `isCurrent` guards
// against a stale response clobbering state after a server switch mid-fetch:
// the metadata only lands if this client is still the active one.
async function fetchMetadataBehind(
  client: Client,
  isCurrent: () => boolean,
  apply: (project: Project | null, home: string | null, directory: string | null) => void,
): Promise<void> {
  try {
    const [proj, paths] = await Promise.all([
      client.project.current().catch(() => null),
      client.path.get().catch(() => null),
    ])
    if (!isCurrent()) return
    apply(proj, paths?.home ?? null, paths?.directory ?? null)
  } catch {
    // Server might be offline — metadata stays null, the client still works.
  }
}

export const useConnections = create<ConnectionsState>((set, get) => ({
  connections: [],
  activeConnection: null,
  client: null,
  clientBase: null,
  serverHome: null,
  serverDirectory: null,
  currentProject: null,
  recentDirectories: [],
  isLoading: true,
  error: null,
  routeStatus: "idle",
  routeError: null,

  loadConnections: async () => {
    try {
      set({ isLoading: true, error: null })
      const [stored, recentRaw] = await Promise.all([
        SecureStore.getItemAsync(CONNECTIONS_KEY),
        SecureStore.getItemAsync(RECENT_DIRS_KEY),
      ])
      const saved: Array<ServerConnection | (Omit<ServerConnection, "type"> & { type: "cloud" })> = stored
        ? JSON.parse(stored)
        : []
      const connections: ServerConnection[] = saved.map((connection) => (
        connection.type === "cloud" ? { ...connection, type: "tunnel" } : connection
      ))
      const recentDirectories: string[] = recentRaw ? JSON.parse(recentRaw) : []

      // Find active connection
      const active = connections.find((c) => c.active) || null

      // Create client for active connection
      let client: Client | null = null
      let base: ClientBase | null = null
      if (active) {
        const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`)
        const auth = buildAuth(active.username, password)
        // A ZeroTier/Tailscale profile must wait until its app-local relay is
        // ready; refreshActiveRoute() below resolves it and probes the API.
        if (!active.zerotier && !active.tailscale) {
          // The resolveApi() probe stays BEFORE the publish: it chooses which
          // client to build, so #189's split starts after the client exists.
          const { api, resolved } = await resolveApi(active, auth)
          const built = buildClient(active.url, active.directory, auth, api)
          client = built.client
          base = built.base
          // Persist a probe that was only just discovered, so the next launch
          // picks the same transport without probing again.
          if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
        }
      }

      // Publish the client immediately — the SSE stream starts off this, and
      // must not wait on the metadata fetches below (#189).
      set({
        connections,
        activeConnection: active,
        client,
        clientBase: base,
        currentProject: null,
        serverHome: null,
        serverDirectory: null,
        recentDirectories,
        isLoading: false,
      })
      if (active) void get().refreshActiveRoute()

      // Metadata fills in behind the publish, guarded so a stale response
      // can't clobber state after a server switch mid-fetch.
      if (active && client) {
        const requestClient = client
        void fetchMetadataBehind(requestClient, () => get().client === requestClient, (proj, home, directory) =>
          set({ currentProject: proj, serverHome: home, serverDirectory: directory }),
        )
      }
    } catch (error) {
      set({ error: "Failed to load connections", isLoading: false })
    }
  },

  addConnection: async (connection, password) => {
    const id = generateId()
    const newConnection: ServerConnection = {
      ...connection,
      id,
      active: get().connections.length === 0, // First connection is active
    }

    const connections = [...get().connections, newConnection]

    // Store password separately if provided
    if (password) {
      await SecureStore.setItemAsync(`${PASSWORDS_PREFIX}${id}`, password)
    }
    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // If this is the first/active connection, create client
    let client = get().client
    let base = get().clientBase
    let activeConnection = get().activeConnection

    if (newConnection.active) {
      activeConnection = newConnection
      if (newConnection.zerotier || newConnection.tailscale) {
        set({
          connections,
          activeConnection,
          client: null,
          clientBase: null,
          currentProject: null,
          serverHome: null,
          serverDirectory: null,
        })
        void get().refreshActiveRoute()
        return
      }
      const auth = buildAuth(newConnection.username, password)
      const { api, resolved } = await resolveApi(newConnection, auth)
      if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
      const built = buildClient(newConnection.url, newConnection.directory, auth, api)
      client = built.client
      base = built.base

      // Publish the client first so SSE can start; metadata fills in behind
      // it (#189), guarded against a server switch mid-fetch.
      set({ connections, activeConnection, client, clientBase: base, currentProject: null, serverHome: null, serverDirectory: null })
      void fetchMetadataBehind(built.client, () => get().client === built.client, (proj, home, directory) =>
        set({ currentProject: proj, serverHome: home, serverDirectory: directory }),
      )
      return
    }

    set({
      connections,
      activeConnection,
      client,
      clientBase: base,
      currentProject: get().currentProject,
      serverHome: get().serverHome,
      serverDirectory: get().serverDirectory,
    })
  },

  removeConnection: async (id) => {
    const connections = get().connections.filter((c) => c.id !== id)

    // Remove stored password.
    await SecureStore.deleteItemAsync(`${PASSWORDS_PREFIX}${id}`)
    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // If removing active connection, clear client
    const wasActive = get().activeConnection?.id === id
    if (wasActive) {
      const newActive = connections[0] || null
      if (newActive) {
        // Mark new connection as active
        newActive.active = true
        await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
        const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${newActive.id}`)
        const auth = buildAuth(newActive.username, password)
        if (newActive.zerotier || newActive.tailscale) {
          set({
            connections,
            activeConnection: newActive,
            client: null,
            clientBase: null,
            currentProject: null,
            serverHome: null,
            serverDirectory: null,
          })
          void get().refreshActiveRoute()
        } else {
          const { api, resolved } = await resolveApi(newActive, auth)
          const built = buildClient(newActive.url, newActive.directory, auth, api)
          if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
          set({
            connections,
            activeConnection: newActive,
            client: built.client,
            clientBase: built.base,
            currentProject: null,
            serverHome: null,
            serverDirectory: null,
          })
          void fetchMetadataBehind(built.client, () => get().client === built.client, (proj, home, directory) =>
            set({ currentProject: proj, serverHome: home, serverDirectory: directory }),
          )
        }
      } else {
        set({
          connections,
          activeConnection: null,
          client: null,
          clientBase: null,
          currentProject: null,
          serverHome: null,
          serverDirectory: null,
        })
        void embeddedZeroTier.stop()
        void embeddedTailscale.stop()
        embeddedRoute = null
      }
    } else {
      set({ connections })
    }
  },

  setActiveConnection: async (id) => {
    const connections = get().connections.map((c) => ({
      ...c,
      active: c.id === id,
    }))

    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    const active = connections.find((c) => c.id === id) || null
    let client: Client | null = null
    let base: ClientBase | null = null

    if (active) {
      const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`)
      const auth = buildAuth(active.username, password)
      // VPN profiles get their client from refreshActiveRoute() once the
      // app-local relay is ready; probe the API there, not against the
      // unreachable remote URL.
      if (!active.zerotier && !active.tailscale) {
        const { api } = await resolveApi(active, auth)
        const built = buildClient(active.url, active.directory, auth, api)
        client = built.client
        base = built.base
      }
      // Update last connected time
      active.lastConnected = Date.now()
      await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
    }

    // Publish the client immediately so SSE can start; metadata fills in
    // behind it (#189), guarded against a server switch mid-fetch.
    set({ connections, activeConnection: active, client, clientBase: base, currentProject: null, serverHome: null, serverDirectory: null })
    if (active) void get().refreshActiveRoute()
    else {
      void embeddedZeroTier.stop()
      void embeddedTailscale.stop()
      embeddedRoute = null
    }
    // Breadcrumb at publish time, not after the metadata fetch: the old
    // placement fired only if both metadata fetches resolved and the stale
    // guard passed, so a slow/offline server lost the breadcrumb entirely
    // (LOW 6). hasProject is unknown at publish — report false.
    addBreadcrumb({
      category: "connection",
      message: active ? `active connection set: ${active.type}` : "active connection cleared",
      data: { id: active?.id, type: active?.type, hasProject: false },
    })
    if (active && client) {
      const requestClient = client
      void fetchMetadataBehind(requestClient, () => get().client === requestClient, (proj, home, directory) => {
        set({ currentProject: proj, serverHome: home, serverDirectory: directory })
      })
    }
  },

  testConnection: async (connection, source, password) => {
    track(AnalyticsEvent.ConnectionAttempted, { source })
    let pendingTailscaleLogin = false
    try {
      const auth = buildAuth(connection.username, password)
      // Resolve the VPN route first (when any): probing the remote URL before
      // the app-local relay is up would always fail. Non-VPN connections pass
      // through with their stored URL.
      const resolved = await resolveConnectionRoute(connection)
      // Probe before anything else. Against a v1 server the v2 health route is not
      // a route at all — it falls through to the web SPA and answers 200 with HTML,
      // which used to read as "connected" and then failed on every real request.
      const identity = await probeServer({ baseUrl: resolved.baseUrl, directory: connection.directory, auth })
      const client = createClient({
        baseUrl: resolved.baseUrl,
        directory: connection.directory,
        auth,
        api: identity.api,
      })

      await client.global.health(CONNECTION_TEST_TIMEOUT_MS)
      track(AnalyticsEvent.ConnectionSucceeded, { source })
      return { ok: true, api: identity.api, serverVersion: identity.version }
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error)
      if (connection.zerotier) {
        const zeroTierStatus = await embeddedZeroTier.getStatus().catch(() => null)
        if (zeroTierStatus?.state === "error" && zeroTierStatus.error && !message.includes(zeroTierStatus.error)) {
          message = `${message}\n\nZeroTier: ${zeroTierStatus.error}`
        }
      }
      if (connection.tailscale) {
        const tailscaleStatus = await embeddedTailscale.getStatus().catch(() => null)
        const loginUrl = tailscaleStatus?.loginUrl || message.match(/Tailscale login required:\s*(\S+)/)?.[1]
        if (loginUrl && (tailscaleStatus?.state === "needs_login" || message.startsWith("Tailscale login required:"))) {
          pendingTailscaleLogin = true
          return { ok: false, error: "Tailscale login required", loginUrl }
        }
        if (tailscaleStatus?.state === "error" && tailscaleStatus.error && !message.includes(tailscaleStatus.error)) {
          message = `${message}\n\nTailscale: ${tailscaleStatus.error}`
        }
      }
      track(AnalyticsEvent.ConnectionFailed, { source, error_class: classifyConnectionError(message) })
      return { ok: false, error: message }
    } finally {
      // Testing any profile may temporarily replace an embedded singleton.
      // Restore the persisted active profile before returning so a failed
      // Tailscale test cannot leave the healthy ZeroTier route unusable.
      if (get().activeConnection && !pendingTailscaleLogin) {
        await get().refreshActiveRoute().catch((restoreError) => {
          log.warn("route", "active route restore failed after connection test", String(restoreError))
        })
      }
    }
  },

  updateConnection: async (id, updates, password) => {
    const connections = get().connections.map((c) => {
      if (c.id !== id) return c
      const merged = { ...c, ...updates }
      // A different URL is a different server: drop the recorded probe so the
      // next client build re-detects the transport instead of reusing the
      // previous server's answer.
      if (updates.url !== undefined && updates.url !== c.url) {
        merged.api = undefined
        merged.serverVersion = undefined
      }
      return merged
    })

    await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))

    // Persist a new password only when one was entered. The edit form loads the
    // password field blank (passwords aren't read back for security), so an
    // empty value means "keep the existing password", not "clear it". Written
    // before the active-client rebuild below so the rebuilt client picks it up.
    if (password) {
      await SecureStore.setItemAsync(`${PASSWORDS_PREFIX}${id}`, password)
    }
    // If updating active connection, recreate client
    if (get().activeConnection?.id === id) {
      const active = connections.find((c) => c.id === id)!
      const password = await SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${id}`)
      const auth = buildAuth(active.username, password)
      if (active.zerotier || active.tailscale) {
        set({
          connections,
          activeConnection: active,
          client: null,
          clientBase: null,
          currentProject: null,
          serverHome: null,
          serverDirectory: null,
        })
        void get().refreshActiveRoute()
        return
      }
      const { api, resolved } = await resolveApi(active, auth)
      const built = buildClient(active.url, active.directory, auth, api)
      if (resolved) await SecureStore.setItemAsync(CONNECTIONS_KEY, JSON.stringify(connections))
      // Publish the rebuilt client immediately; metadata fills in behind it
      // (#189), guarded against a server switch mid-fetch.
      set({
        connections,
        activeConnection: active,
        client: built.client,
        clientBase: built.base,
        currentProject: null,
        serverHome: null,
        serverDirectory: null,
      })
      void fetchMetadataBehind(built.client, () => get().client === built.client, (proj, home, directory) =>
        set({ currentProject: proj, serverHome: home, serverDirectory: directory }),
      )
    } else {
      set({ connections })
    }
  },

  refreshProject: async () => {
    const client = get().client
    if (!client) return

    try {
      const project = await client.project.current()
      set({ currentProject: project })
    } catch {
      set({ currentProject: null })
    }
  },

  clientForDirectory: (directory) => {
    const base = get().clientBase
    if (!base) return null
    // Resolve against the server home: a relative directory reaching the v2
    // server as a location makes session creation fail ("Path is not
    // absolute"). When it cannot be resolved, fall back to the active client
    // instead of building one rooted at a bad path.
    const resolved = directory === undefined ? undefined : resolveDirectory(directory, get().serverHome)
    const active = get().activeConnection
    if (active?.directory === resolved || (directory !== undefined && resolved === null)) return get().client
    return createClient({ baseUrl: base.baseUrl, directory: resolved ?? undefined, auth: base.auth, api: base.api })
  },

  switchDirectory: async (directory) => {
    const active = get().activeConnection
    if (!active) return
    // Update connection directory and recreate client. Normalize trailing
    // slashes so "/home/user" and "/home/user/" don't diverge (recent-dir
    // duplicates + a mismatched "current directory" highlight), and resolve
    // "~"/relative input against the server home: the v2 server rejects a
    // relative location ("Path is not absolute") on session creation.
    const dir = resolveDirectory(directory, get().serverHome) ?? undefined
    const clearing = !directory?.trim()
    if (!clearing && !dir) return

    // Validate the target before persisting it. An invalid directory must not
    // replace the last known-good directory in the connection settings.
    if (dir && dir !== active.directory) {
      const client = get().clientForDirectory(dir)
      if (!client) throw new Error("No active connection")
      await client.path.get()
    }

    await get().updateConnection(active.id, { directory: dir })
    // Record in recents if it's a real directory
    if (dir) await get().addRecentDirectory(dir)
  },

  addRecentDirectory: async (directory) => {
    // Only absolute directories are useful: a relative entry would poison the
    // next switchDirectory/create with a location the server rejects.
    const absolute = resolveDirectory(directory, get().serverHome)
    if (!absolute) return
    const current = get().recentDirectories
    // Move to front, dedup, cap at MAX
    const updated = [absolute, ...current.filter((d) => d !== absolute)].slice(0, MAX_RECENT_DIRS)
    set({ recentDirectories: updated })
    await SecureStore.setItemAsync(RECENT_DIRS_KEY, JSON.stringify(updated))
  },

  refreshActiveRoute: (forceRestart = false) => {
    const active = get().activeConnection
    if (active) {
      set({
        routeStatus: "checking",
        routeError: null,
        ...(forceRestart && active.zerotier ? { client: null, clientBase: null } : {}),
      })
    }
    const run = routeRefreshQueue.then(async () => {
      const generation = ++routeGeneration
      const active = get().activeConnection
      try {
        if (!active) {
          if (generation === routeGeneration) set({ routeStatus: "idle", routeError: null })
          return
        }

        log.info("route", "refresh start", `force=${forceRestart}`)
        // Only stop the other embedded engine when changing technologies.
        // Stopping an inactive tsnet instance can block long-background
        // ZeroTier recovery for seconds, even though its relay is unrelated.
        // `embeddedRoute` is maintained by resolveConnectionRoute/stop(), so it
        // is null whenever no embedded engine is running.
        const target: "zerotier" | "tailscale" | null = active.zerotier ? "zerotier" : active.tailscale ? "tailscale" : null
        const stale = embeddedRoute !== null && embeddedRoute !== target ? embeddedRoute : null
        const stopOtherRelay = stale ? stopEmbeddedRelay(stale) : Promise.resolve()
        const [password] = await Promise.all([
          SecureStore.getItemAsync(`${PASSWORDS_PREFIX}${active.id}`),
          stopOtherRelay,
        ])
        const auth = buildAuth(active.username, password)
        if (generation !== routeGeneration || get().activeConnection?.id !== active.id) return
        // Do not restart a live ZeroTier relay because a one-shot health probe
        // timed out. The probe uses a separate short-lived socket and can fail
        // while the long-lived SSE transport is healthy; restarting here would
        // disconnect the current screen. SSE reconnects request a forced
        // restart after repeated failures instead.
        const resolved = await resolveConnectionRoute(active, forceRestart)
        if (generation !== routeGeneration || get().activeConnection?.id !== active.id) return

        if (get().clientBase?.baseUrl === resolved.baseUrl) {
          set({ routeStatus: resolved.route, routeError: null })
          log.info("route", "refresh reused transport", resolved.route)
          return
        }

        const { api } = await resolveApi(active, auth, resolved.baseUrl)
        if (generation !== routeGeneration || get().activeConnection?.id !== active.id) return
        const built = buildClient(resolved.baseUrl, active.directory, auth, api)
        set({
          client: built.client,
          clientBase: built.base,
          routeStatus: resolved.route,
          routeError: null,
        })
        log.info("route", "transport ready", resolved.route)

        // Publish the ready transport before fetching optional metadata so
        // sessions, SSE, and the catalog can start without waiting for these
        // extra requests to complete.
        const [project, paths] = await Promise.all([
          built.client.project.current().catch(() => null),
          built.client.path.get().catch(() => null),
        ])
        if (generation !== routeGeneration || get().activeConnection?.id !== active.id) return
        set({
          currentProject: project,
          serverHome: paths?.home || null,
          serverDirectory: paths?.directory || null,
        })
      } catch (error) {
        if (generation !== routeGeneration) return
        set({
          routeStatus: "error",
          routeError: error instanceof Error ? error.message : String(error),
        })
        log.warn("route", "refresh failed", String(error))
      }
    })
    routeRefreshQueue = run.catch(() => {})
    return run
  },
}))

// Network changes invalidate the physical path used by both embedded relays.
// Let the native node recover first, then rebuild only the active route.
function refreshEmbeddedRouteOnNetworkChange(route: "zerotier" | "tailscale", available: boolean) {
  const active = useConnections.getState().activeConnection
  if (!active?.[route]) return
  const previous = route === "zerotier" ? zeroTierNetworkAvailable : tailscaleNetworkAvailable
  if (route === "zerotier") zeroTierNetworkAvailable = available
  else tailscaleNetworkAvailable = available
  if (!available) {
    // The app-local relay is bound to the lost physical path. Remove its
    // client now so the layout aborts SSE instead of retrying its old port
    // until Android reports a fully validated replacement network.
    if (route === "zerotier") {
      useConnections.setState({ client: null, clientBase: null, routeStatus: "checking", routeError: null })
    }
    return
  }
  if (previous !== false) return
  // A ZeroTier node owns its libzt sockets and cannot rebind them to Android's
  // replacement network. Native only emits available after the replacement
  // network has an address, default route, DNS, and validation.
  void useConnections.getState().refreshActiveRoute(route === "zerotier")
}

embeddedZeroTier.addNetworkListener((event) => refreshEmbeddedRouteOnNetworkChange("zerotier", event.available))
embeddedTailscale.addNetworkListener((event) => refreshEmbeddedRouteOnNetworkChange("tailscale", event.available))
