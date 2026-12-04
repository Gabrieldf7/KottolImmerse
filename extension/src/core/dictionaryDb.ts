import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type {
  AnkiSyncStats,
  DictionaryLookupResponse,
  WordStatus,
  WordStatusRecord,
} from "../types/subtitle";

interface KotoImmerseDB extends DBSchema {
  dictCache: {
    key: string;
    value: {
      key: string;
      updatedAt: number;
      data: DictionaryLookupResponse;
    };
  };
  wordStatuses: {
    key: string;
    value: WordStatusRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<KotoImmerseDB>> | null = null;

function getDb(): Promise<IDBPDatabase<KotoImmerseDB>> {
  if (!dbPromise) {
    dbPromise = openDB<KotoImmerseDB>("kotoimmerse-db", 2, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("dictCache")) {
          db.createObjectStore("dictCache", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("wordStatuses")) {
          db.createObjectStore("wordStatuses", { keyPath: "lemma" });
        }
      },
    });
  }
  return dbPromise;
}

export async function getCachedDictionaryEntry(
  key: string
): Promise<DictionaryLookupResponse | null> {
  try {
    const db = await getDb();
    const record = await db.get("dictCache", key);
    return record?.data ?? null;
  } catch {
    return null;
  }
}

export async function setCachedDictionaryEntry(
  key: string,
  data: DictionaryLookupResponse
): Promise<void> {
  try {
    const db = await getDb();
    await db.put("dictCache", {
      key,
      updatedAt: Date.now(),
      data,
    });
  } catch {
    // Ignore IndexedDB quota/private-mode errors
  }
}

export async function getAllWordStatuses(): Promise<
  Map<string, WordStatusRecord>
> {
  const map = new Map<string, WordStatusRecord>();
  try {
    const db = await getDb();
    const all = await db.getAll("wordStatuses");
    for (const rec of all) {
      map.set(rec.lemma, rec);
    }
  } catch {
    // Ignore IndexedDB errors
  }
  return map;
}

export async function setManualWordStatus(
  lemma: string,
  status: WordStatus
): Promise<void> {
  const clean = lemma.trim();
  if (!clean) return;
  try {
    const db = await getDb();
    await db.put("wordStatuses", {
      lemma: clean,
      status,
      source: "manual",
      updatedAt: Date.now(),
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function replaceAnkiWordStatuses(
  entries: Array<{ lemma: string; status: "known" | "learning" }>
): Promise<AnkiSyncStats> {
  const db = await getDb();
  const tx = db.transaction("wordStatuses", "readwrite");
  const store = tx.objectStore("wordStatuses");

  const existing = await store.getAll();
  const manualLemmas = new Set<string>();

  for (const rec of existing) {
    if (rec.source === "manual") {
      manualLemmas.add(rec.lemma);
    } else {
      await store.delete(rec.lemma);
    }
  }

  const now = Date.now();
  for (const entry of entries) {
    const clean = entry.lemma.trim();
    if (!clean || manualLemmas.has(clean)) continue;
    await store.put({
      lemma: clean,
      status: entry.status,
      source: "anki",
      updatedAt: now,
    });
  }

  const finalRecords = await store.getAll();
  await tx.done;

  let known = 0;
  let learning = 0;
  let ignored = 0;
  for (const rec of finalRecords) {
    if (rec.status === "known") known++;
    else if (rec.status === "learning") learning++;
    else if (rec.status === "ignored") ignored++;
  }
  return { known, learning, ignored };
}

export async function getWordStatusCounts(): Promise<AnkiSyncStats> {
  const map = await getAllWordStatuses();
  let known = 0;
  let learning = 0;
  let ignored = 0;
  for (const rec of map.values()) {
    if (rec.status === "known") known++;
    else if (rec.status === "learning") learning++;
    else if (rec.status === "ignored") ignored++;
  }
  return { known, learning, ignored };
}
