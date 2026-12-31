import { pictureKey } from '../../shared/archive/preferences.ts';
import { Storage } from '../../shared/storage.ts';
import type { SavedSession } from '../../shared/storage.ts';
import type { Attachment } from '../../shared/archive/chats.ts';

type Capture = { data: string; mediaType: string };

function toBlob(frame: Capture): Blob {
  const bytes = Uint8Array.from(atob(frame.data), c => c.charCodeAt(0));
  return new Blob([bytes], { type: frame.mediaType });
}

export async function pictureData(blob: Blob): Promise<Capture> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { data: btoa(binary), mediaType: blob.type };
}

export class ArchiveWriter {
  pending = Promise.resolve();
  private warn: (id: string, message: string) => void;

  constructor(warn: (id: string, message: string) => void) {
    this.warn = warn;
  }

  enqueue(chat: SavedSession, imageId?: string, frame?: Promise<Capture | null>): void {
    this.pending = this.pending.then(async () => {
      try {
        await this.commit(chat, imageId, frame);
      } catch (error) {
        this.warn(chat.id, 'Chat not saved. ' + String(error));
      }
    });
  }

  private async commit(chat: SavedSession, imageId?: string, frame?: Promise<Capture | null>): Promise<void> {
    let picture: Attachment | undefined;
    try {
      if (imageId && frame && (await chrome.storage.local.get(pictureKey))[pictureKey] === true) {
        const image = await frame;
        if (!image) throw new Error('Screenshot unavailable.');
        picture = { imageId, blob: toBlob(image) };
      }
      await Storage.saveChat(chat, picture);
    } catch (error) {
      if (!imageId) throw error;
      await Storage.saveChat(chat);
      this.warn(chat.id, 'Screenshot not saved. ' + String(error));
    }
    const channel = new BroadcastChannel('tark-history');
    channel.postMessage(chat.id);
    channel.close();
  }
}
