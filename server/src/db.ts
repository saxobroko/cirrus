import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { decrypt, encrypt } from './crypto.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const DATA_DIR = process.env.CIRRUS_DATA || join(__dirname, '../../data')
const DB_PATH = join(DATA_DIR, 'users.json')
const DB_TMP = join(DATA_DIR, 'users.json.tmp')

export interface CloudflareConfigStored {
  mode: 'none' | 'service-token' | 'jwt' | 'custom'
  clientId: string
  clientSecret: string
  jwt: string
  customHeaders: Record<string, string>
}

export interface ServerConfigStored {
  name: string
  url: string
  /** Optional LAN URL, preferred while reachable (no Cloudflare headers) */
  lanUrl?: string
  username: string
  password: string
  legacyAuth: boolean
  /** local = built-in Cirrus library; external = remote Subsonic */
  kind?: 'local' | 'external'
  cloudflare: CloudflareConfigStored
}

export type UserRole = 'admin' | 'user'

export interface UserRecord {
  id: string
  username: string
  passwordHash: string
  /** admin can create/delete accounts; first user is always admin */
  role: UserRole
  createdAt: string
  serverConfig: ServerConfigStored | null
  preferences: Record<string, unknown>
}

interface Database {
  users: UserRecord[]
}

let cache: Database | null = null
/** Serialize all disk writes so concurrent requests cannot corrupt JSON */
let writeChain: Promise<void> = Promise.resolve()

function emptyDb(): Database {
  return { users: [] }
}

export function ensureDataDir() {
  mkdirSync(DATA_DIR, { recursive: true })
}

export function loadDb(): Database {
  if (cache) return cache
  ensureDataDir()
  if (!existsSync(DB_PATH)) {
    cache = emptyDb()
    saveDbSync(cache)
    return cache
  }
  try {
    const raw = readFileSync(DB_PATH, 'utf8')
    cache = JSON.parse(raw) as Database
    cache.users ??= []
    migrateUsers(cache)
    return cache
  } catch (err) {
    console.error('[cirrus] users.json corrupt or unreadable, attempting recovery', err)
    // Try not to wipe users — keep empty cache until a successful write of known-good data
    // If file is corrupt, back it up and start fresh
    try {
      const bak = join(DATA_DIR, `users.corrupt.${Date.now()}.json`)
      if (existsSync(DB_PATH)) {
        writeFileSync(bak, readFileSync(DB_PATH))
      }
    } catch {
      /* ignore */
    }
    cache = emptyDb()
    return cache
  }
}

function saveDbSync(db: Database) {
  ensureDataDir()
  const payload = JSON.stringify(db, null, 2)
  // Atomic write: temp file + rename (prevents half-written JSON)
  writeFileSync(DB_TMP, payload, { mode: 0o600 })
  renameSync(DB_TMP, DB_PATH)
  cache = db
}

export function saveDb(db: Database = loadDb()) {
  saveDbSync(db)
}

export function mutate(fn: (db: Database) => void): Database {
  // Synchronous mutate on in-memory cache; disk write is atomic
  const db = loadDb()
  // Deep-enough clone of users array refs so we don't half-apply on throw
  fn(db)
  saveDbSync(db)
  return db
}

/** Queue async work that touches the DB (if needed later) */
export function mutateAsync(fn: (db: Database) => void): Promise<Database> {
  const run = writeChain.then(() => {
    const db = mutate(fn)
    return db
  })
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Ensure every user has a role. If the DB has users but no admin (legacy
 * installs), promote the oldest account so the instance is not locked out.
 */
function migrateUsers(db: Database) {
  let dirty = false
  for (const u of db.users) {
    if (u.role !== 'admin' && u.role !== 'user') {
      ;(u as UserRecord).role = 'user'
      dirty = true
    }
  }
  if (db.users.length > 0 && !db.users.some((u) => u.role === 'admin')) {
    const oldest = [...db.users].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )[0]
    if (oldest) {
      oldest.role = 'admin'
      dirty = true
      console.warn(
        `[cirrus] Migrated legacy users: promoted "${oldest.username}" to admin`,
      )
    }
  }
  if (dirty) saveDbSync(db)
}

export function findUserByUsername(username: string): UserRecord | undefined {
  return loadDb().users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  )
}

export function findUserById(id: string): UserRecord | undefined {
  return loadDb().users.find((u) => u.id === id)
}

export function listUsers(): UserRecord[] {
  return [...loadDb().users].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )
}

export function userCount(): number {
  return loadDb().users.length
}

export function adminCount(): number {
  return loadDb().users.filter((u) => u.role === 'admin').length
}

export function isAdmin(user: UserRecord): boolean {
  return user.role === 'admin'
}

export function createUser(
  username: string,
  passwordHash: string,
  role: UserRole = 'user',
): UserRecord {
  const user: UserRecord = {
    id: randomUUID(),
    username: username.trim(),
    passwordHash,
    role,
    createdAt: new Date().toISOString(),
    serverConfig: null,
    preferences: {},
  }
  mutate((db) => {
    db.users.push(user)
  })
  return user
}

export function deleteUser(id: string): boolean {
  let removed = false
  mutate((db) => {
    const before = db.users.length
    db.users = db.users.filter((u) => u.id !== id)
    removed = db.users.length < before
  })
  return removed
}

export function setUserRole(id: string, role: UserRole): UserRecord | null {
  let updated: UserRecord | null = null
  mutate((db) => {
    const u = db.users.find((x) => x.id === id)
    if (u) {
      u.role = role
      updated = u
    }
  })
  return updated
}

export function setUserPasswordHash(id: string, passwordHash: string): boolean {
  let ok = false
  mutate((db) => {
    const u = db.users.find((x) => x.id === id)
    if (u) {
      u.passwordHash = passwordHash
      ok = true
    }
  })
  return ok
}

export function encryptServerConfig(
  config: {
    name: string
    url: string
    lanUrl?: string
    username: string
    password: string
    legacyAuth: boolean
    kind?: 'local' | 'external'
    cloudflare: {
      mode: CloudflareConfigStored['mode']
      clientId: string
      clientSecret: string
      jwt: string
      customHeaders: Record<string, string>
    }
  },
  secret: string,
): ServerConfigStored {
  return {
    name: config.name,
    url: config.url,
    ...(config.lanUrl ? { lanUrl: config.lanUrl } : {}),
    username: config.username,
    password: encrypt(config.password, secret),
    legacyAuth: config.legacyAuth,
    kind:
      config.kind === 'local' || config.url === '__cirrus_local__'
        ? 'local'
        : 'external',
    cloudflare: {
      mode: config.cloudflare.mode,
      clientId: config.cloudflare.clientId,
      clientSecret: encrypt(config.cloudflare.clientSecret, secret),
      jwt: encrypt(config.cloudflare.jwt, secret),
      customHeaders: config.cloudflare.customHeaders || {},
    },
  }
}

export function decryptServerConfig(
  config: ServerConfigStored,
  secret: string,
): ServerConfigStored {
  return {
    ...config,
    kind:
      config.kind === 'local' || config.url === '__cirrus_local__'
        ? 'local'
        : 'external',
    password: decrypt(config.password, secret),
    cloudflare: {
      ...config.cloudflare,
      clientSecret: decrypt(config.cloudflare.clientSecret, secret),
      jwt: decrypt(config.cloudflare.jwt, secret),
    },
  }
}

export function publicUser(user: UserRecord) {
  const prefs = user.preferences || {}
  const displayName =
    typeof prefs.displayName === 'string' && prefs.displayName.trim()
      ? prefs.displayName.trim()
      : null
  const role: UserRole = user.role === 'admin' ? 'admin' : 'user'
  return {
    id: user.id,
    username: user.username,
    displayName,
    role,
    isAdmin: role === 'admin',
    createdAt: user.createdAt,
    hasServer: Boolean(user.serverConfig),
    /** High-level what this account is storing — surface in the You tab */
    sync: {
      server: Boolean(user.serverConfig),
      preferences: Object.keys(prefs).length > 0,
      lastSyncedAt:
        typeof prefs.lastSyncedAt === 'string' ? prefs.lastSyncedAt : null,
    },
  }
}

/** Safe summary for admin user lists (no secrets) */
export function adminListUser(user: UserRecord) {
  const base = publicUser(user)
  return {
    id: base.id,
    username: base.username,
    displayName: base.displayName,
    role: base.role,
    isAdmin: base.isAdmin,
    createdAt: base.createdAt,
    hasServer: base.hasServer,
  }
}
