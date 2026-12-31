import type { SavedSession, SavedSessionSummary } from '../storage.ts';
import { isJsonObject } from '../json.ts';
import type { JsonValue } from '../json.ts';
import { chatRange, read, write } from './database.ts';

export interface Attachment {
  imageId: string;
  blob: Blob;
}

interface Summary extends SavedSessionSummary {
  count: number;
  eventBytes: number;
  imageBytes: number;
}

function safeRow(row: JsonValue): JsonValue {
  if (!isJsonObject(row) || typeof row.type !== 'string') throw new Error('Invalid chat history row.');
  if (row.type !== 'agent_response') return row;
  const { reasoning: _reasoning, rawResponse: _raw, ...rest } = row;
  return { ...rest, rawResponse: '' };
}

function summaryOf(raw: unknown): Summary | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw) || typeof raw.id !== 'string' || typeof raw.savedAt !== 'number'
    || typeof raw.count !== 'number' || typeof raw.eventBytes !== 'number' || typeof raw.imageBytes !== 'number') {
    throw new Error('Invalid chat summary.');
  }
  return { ...raw, id: raw.id, count: raw.count, eventBytes: raw.eventBytes, imageBytes: raw.imageBytes };
}

function bytes(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export async function save(db: IDBDatabase, chat: SavedSession, picture?: Attachment, importing = false): Promise<void> {
  const { id, history = [], planSteps, records, pageUrl, ...fields } = chat;
  await write(db, async (tx) => {
    const chats = tx.objectStore('chats');
    if (await read(tx.objectStore('metadata').get(['deleted', id]))) return;
    const prev = summaryOf(await read<unknown>(chats.get(id)));
    if (prev && (importing || prev.count > history.length || (prev.savedAt && chat.savedAt && prev.savedAt > chat.savedAt))) return;
    let eventBytes = prev?.eventBytes ?? 0;
    let imageBytes = prev?.imageBytes ?? 0;
    for (let i = prev?.count ?? 0; i < history.length; i++) {
      const row = safeRow(history[i]);
      tx.objectStore('events').add(row, [id, i]);
      eventBytes += bytes(row);
    }
    if (picture) {
      const images = tx.objectStore('images');
      const key = [id, picture.imageId];
      if (!await read(images.getKey(key))) {
        images.add(picture.blob, key);
        imageBytes += picture.blob.size;
      }
    }
    const details = { planSteps, records, pageUrl };
    tx.objectStore('details').put(details, id);
    const summary: Summary = {
      ...fields, id, savedAt: chat.savedAt ?? Date.now(), count: history.length, eventBytes, imageBytes,
      bytes: eventBytes + imageBytes + bytes(details)
    };
    chats.put(summary, id);
  });
}

export async function load(db: IDBDatabase, id: string): Promise<SavedSession | null> {
  const tx = db.transaction(['chats', 'details', 'events']);
  const summary = summaryOf(await read<unknown>(tx.objectStore('chats').get(id)));
  if (!summary) return null;
  const { count, eventBytes: _events, imageBytes: _images, ...fields } = summary;
  const details = await read<unknown>(tx.objectStore('details').get(id));
  const rows = await read<Array<unknown>>(tx.objectStore('events').getAll(chatRange(id)));
  const history = rows.filter(isJsonObject);
  if (!isJsonObject(details) || rows.length !== count || history.length !== count || !history.every(row => typeof row.type === 'string')) throw new Error('Incomplete chat history.');
  return { ...fields, ...details, history };
}

export function recent(db: IDBDatabase, limit: number): Promise<Array<SavedSessionSummary>> {
  const cursor = db.transaction('chats').objectStore('chats').index('recent').openCursor(null, 'prev');
  return new Promise((resolve, reject) => {
    const list: Array<SavedSessionSummary> = [];
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item || list.length >= limit) return resolve(list);
      try {
        const summary = summaryOf(item.value);
        if (!summary) throw new Error('Missing chat summary.');
        list.push(summary);
      } catch (error) {
        reject(error);
        return;
      }
      item.continue();
    };
  });
}

export async function remove(db: IDBDatabase, id: string): Promise<void> {
  await write(db, async (tx) => {
    tx.objectStore('metadata').put(true, ['deleted', id]);
    for (const name of ['chats', 'details']) tx.objectStore(name).delete(id);
    for (const name of ['events', 'images']) tx.objectStore(name).delete(chatRange(id));
  });
}
