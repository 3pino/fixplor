import { describe, expect, it } from 'vitest';
import { fromMount, inMount, mountPlaces, searchMounts } from './mounts';

describe('割り当てドライブとマウント', () => {
  const places = mountPlaces([{ path: 'Z:\\' }, { path: '/mnt/nas' }, { path: '/mnt/nas/inner' }]);

  it('このデバイスのパスに直す', () => {
    expect(places.map((p) => [p.dir, p.label])).toEqual([
      ['Z:', 'Z:'],
      ['mnt/nas', '/mnt/nas'],
      ['mnt/nas/inner', '/mnt/nas/inner'],
    ]);
    expect(fromMount(places, places[0].id, 'a/b.txt')).toBe('Z:/a/b.txt');
    expect(fromMount(places, places[1].id, '')).toBe('mnt/nas');
    expect(fromMount(places, 'p1', 'a')).toBeNull();
  });

  it('探す依頼にマウントを足し、このデバイスの基準点と除くフォルダを直す', () => {
    const req = searchMounts(
      { words: ['a'], dirsOnly: false, limit: 10, anchors: [{ place: 'local', dir: 'Z:/work', kind: 'here' }, { place: 'p1', dir: 'x', kind: 'bookmark' }], exclude: [['local', 'Z:/work'], ['local', 'C:/a']], places: [{ id: 'p1', label: 'NAS' }] },
      places.slice(0, 1),
      'local',
    );
    expect(req.places.map((p) => p.label)).toEqual(['NAS', 'Z:']);
    expect(req.anchors.map((a) => [a.place, a.dir])).toEqual([['local', 'Z:/work'], ['p1', 'x'], [places[0].id, 'work']]);
    expect(req.exclude).toEqual([['local', 'Z:/work'], ['local', 'C:/a'], [places[0].id, 'work']]);
  });

  it('含むマウントのうち、いちばん深いものを選ぶ', () => {
    expect(inMount(places, 'Z:/a')).toEqual({ place: places[0].id, dir: 'a' });
    expect(inMount(places, 'mnt/nas')).toEqual({ place: places[1].id, dir: '' });
    expect(inMount(places, 'mnt/nas/inner/x')).toEqual({ place: places[2].id, dir: 'x' });
    expect(inMount(places, 'mnt/nas2/x')).toBeNull();
    expect(inMount(places, 'C:/Users')).toBeNull();
  });
});
