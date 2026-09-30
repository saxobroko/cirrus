/**
 * Minimal IndexedDB key/value store. localStorage caps out around 5 MB in
 * WKWebView, which a cached library (album lists, track listings, download
 * metadata) blows through quickly.
 */

const DB_NAME = 'cirrus-offline'
const DB_VERSION = 1
export const IDB_STORES = ['api', 'kv'] as const
export type IdbStore = (typeof IDB_STORES)[number]

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const name of IDB_STORES) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name)
      }
    }
    req.onsuccess = () => {
      const db = req.result
      // Another tab upgraded the schema — drop our handle so the next call reopens
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'))
  }).catch((err) => {
    dbPromise = null
    throw err
  })
  return dbPromise
}

function run<T>(
  store: IdbStore,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode)
        const req = fn(tx.objectStore(store))
        tx.oncomplete = () => resolve(req.result)
        tx.onerror = () => reject(tx.error ?? req.error)
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'))
      }),
  )
}

export async function idbGet<T>(store: IdbStore, key: string): Promise<T | undefined> {
  try {
    return (await run(store, 'readonly', (s) => s.get(key))) as T | undefined
  } catch {
    return undefined
  }
}

export async function idbSet(store: IdbStore, key: string, value: unknown): Promise<void> {
  try {
    await run(store, 'readwrite', (s) => s.put(value, key))
  } catch {
    /* quota / private mode — caching is best effort */
  }
}

export async function idbDelete(store: IdbStore, key: string): Promise<void> {
  try {
    await run(store, 'readwrite', (s) => s.delete(key))
  } catch {
    /* ignore */
  }
}

export async function idbClear(store: IdbStore): Promise<void> {
  try {
    await run(store, 'readwrite', (s) => s.clear())
  } catch {
    /* ignore */
  }
}

export async function idbCount(store: IdbStore): Promise<number> {
  try {
    return await run(store, 'readonly', (s) => s.count())
  } catch {
    return 0
  }
}
