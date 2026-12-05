import { describe, expect, it } from 'vitest';
import { onAnyScreen, parseWindow } from './windowState';

describe('ウィンドウの位置と大きさ', () => {
  it('保存した文字列を読む。形が違うもの・小さすぎるものは捨てる', () => {
    expect(parseWindow('{"x":10.4,"y":20,"width":1100,"height":720,"maximized":true}')).toEqual({ x: 10, y: 20, width: 1100, height: 720, maximized: true });
    expect(parseWindow('{"x":0,"y":0,"width":900,"height":700}')?.maximized).toBe(false);
    expect(parseWindow(null)).toBeNull();
    expect(parseWindow('not json')).toBeNull();
    expect(parseWindow('{"x":"a","y":0,"width":900,"height":700}')).toBeNull();
    expect(parseWindow('{"x":0,"y":0,"width":50,"height":700}')).toBeNull();
  });

  it('位置が、つながっている画面の中にあるときだけ使う', () => {
    const screens = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 1280, height: 1024 },
    ];
    const at = (x: number, y: number) => ({ x, y, width: 800, height: 600, maximized: false });
    expect(onAnyScreen(at(100, 100), screens)).toBe(true);
    expect(onAnyScreen(at(2000, 50), screens)).toBe(true);
    expect(onAnyScreen(at(4000, 50), screens)).toBe(false);
    expect(onAnyScreen(at(100, 2000), screens)).toBe(false);
    expect(onAnyScreen(at(-1000, 0), [])).toBe(false);
  });
});
