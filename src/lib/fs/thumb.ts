// Small copies of images for the grid, made and kept by Rust (src-tauri/src/thumbs.rs)
import { runner, tauriCall, type Call } from './call';

/** The scheme that serves them */
export const THUMB_SCHEME = 'fixthumb';

/** The formats that get a copy (src-tauri/src/thumbs/picture.rs). Others are shown from the file itself */
export const hasThumbnail = (name: string): boolean => /\.(jpe?g|jfif|png|gif|webp|bmp)$/i.test(name);

/** Told after the app starts, with the places that are added: the copies of others are removed */
export async function keepThumbnails(places: readonly { id: string; url: string }[], call: Call = tauriCall): Promise<void> {
  await runner(call)<void>('thumbs_keep', { places: places.map((p) => [p.id, p.url]) }).catch(() => {});
}

/** Removes the copies made for a place. A failure leaves them to be cleared by the system */
export async function forgetThumbnails(place: string, call: Call = tauriCall): Promise<void> {
  await runner(call)<void>('thumbs_forget', { place }).catch(() => {});
}
