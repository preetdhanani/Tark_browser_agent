const stores = ['chats', 'details', 'events', 'images', 'metadata'];
let connection: Promise<IDBDatabase> | undefined;

export function openArchive(): Promise<IDBDatabase> {
  if (connection) return connection;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('tark-history', 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      for (const name of stores) {
        const store = request.result.createObjectStore(name);
        if (name === 'chats') store.createIndex('recent', ['savedAt', 'id']);
      }
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Close other Tark panels and reopen history to finish the update.'));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      const close = () => {
        if (connection === opening) connection = undefined;
        db.close();
      };
      db.onversionchange = close;
      db.onclose = close;
      resolve(db);
    };
  });
  connection = opening;
  void opening.catch(() => { if (connection === opening) connection = undefined; });
  return opening;
}

export function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function write(db: IDBDatabase, work: (tx: IDBTransaction) => Promise<void>): Promise<void> {
  const tx = db.transaction(stores, 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('History transaction aborted.'));
  });
  try {
    await work(tx);
  } catch (error) {
    try { tx.abort(); } finally { await done.catch(() => undefined); }
    throw error;
  }
  await done;
}

export function chatRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id], [id, []], false, true);
}
