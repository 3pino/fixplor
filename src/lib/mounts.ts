// このデバイスの割り当てドライブとネットワークのマウント（netindex/mounts.rs）。ジャンプでは、ネットワークの場所と同じように読む。
// 見つかったものや基準点は、このデバイスの置き場所のパスに直す。

import { childPath } from '@3pino/explorer-kit';
import { fromOs } from './fs/mapping';
import type { NetworkSearch } from './networkJumpIndex';

export type Mount = { path: string };

/** `dir` は、このデバイスの置き場所の中のパス */
export type MountPlace = { id: string; url: string; dir: string; label: string };

export function mountPlaces(mounts: readonly Mount[]): MountPlace[] {
  return mounts.map(({ path }) => ({ id: `mount:${path}`, url: path, dir: fromOs(path), label: path.replace(/(?<=.)[\\/]+$/, '') }));
}

/** このデバイスのパス → それを含むマウントと、その中のパス */
export function inMount(places: readonly MountPlace[], dir: string): { place: string; dir: string } | null {
  let found: MountPlace | null = null;
  for (const m of places) {
    if ((dir === m.dir || dir.startsWith(`${m.dir}/`)) && (!found || m.dir.length > found.dir.length)) found = m;
  }
  return found && { place: found.id, dir: dir.slice(found.dir.length + 1) };
}

/** マウントも探す依頼。基準点と除くフォルダは、マウントの中のパスにも直す */
export function searchMounts(req: NetworkSearch, mounts: readonly MountPlace[], local: string): NetworkSearch {
  const within = (place: string, dir: string) => (place === local ? inMount(mounts, dir) : null);
  return {
    ...req,
    anchors: [...req.anchors, ...req.anchors.flatMap((a) => {
      const at = within(a.place, a.dir);
      return at ? [{ ...a, ...at }] : [];
    })],
    exclude: [...req.exclude, ...req.exclude.flatMap(([place, dir]): [string, string][] => {
      const at = within(place, dir);
      return at ? [[at.place, at.dir]] : [];
    })],
    places: [...req.places, ...mounts.map(({ id, label }) => ({ id, label }))],
  };
}

/** マウントの中のパス → このデバイスのパス。マウントでなければ null */
export function fromMount(places: readonly MountPlace[], place: string, path: string): string | null {
  const m = places.find((p) => p.id === place);
  if (!m) return null;
  return path === '' ? m.dir : childPath(m.dir, path);
}
