import { getItem, setItem } from '@3pino/app-kit-web/core/storage';

// ウィンドウの位置と大きさの保存・復元（デスクトップの最初のウィンドウだけ）。Tauri の API は、使うときに読み込む。

const KEY = 'fixplor.window';
/** 変わってから保存するまでの待ち時間（ms）。ドラッグ中に何度も書かない */
const SAVE_DELAY_MS = 500;

export type SavedWindow = { x: number; y: number; width: number; height: number; maximized: boolean };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 保存した文字列を読む。形が違えば null */
export function parseWindow(text: string | null): SavedWindow | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<SavedWindow> | null;
    if (!v || !finite(v.x) || !finite(v.y) || !finite(v.width) || !finite(v.height) || v.width < 200 || v.height < 200) return null;
    return { x: Math.round(v.x), y: Math.round(v.y), width: Math.round(v.width), height: Math.round(v.height), maximized: v.maximized === true };
  } catch {
    return null;
  }
}

/** 位置が、いまつながっているどれかの画面の中にあるか（画面の外に出したままにしない）。左上から少し内側の点で見る */
export function onAnyScreen(w: SavedWindow, screens: readonly { x: number; y: number; width: number; height: number }[]): boolean {
  const px = w.x + 40;
  const py = w.y + 16;
  return screens.some((s) => px >= s.x && px < s.x + s.width && py >= s.y && py < s.y + s.height);
}

/** 保存した位置・大きさに戻し、以後の変更を保存する。止める関数を返す */
export async function restoreAndTrackWindow(): Promise<() => void> {
  const { getCurrentWindow, availableMonitors, PhysicalPosition, PhysicalSize } = await import('@tauri-apps/api/window');
  const win = getCurrentWindow();
  const saved = parseWindow(getItem(KEY));
  if (saved) {
    try {
      const monitors = (await availableMonitors()).map((m) => ({ x: m.position.x, y: m.position.y, width: m.size.width, height: m.size.height }));
      await win.setSize(new PhysicalSize(saved.width, saved.height));
      if (onAnyScreen(saved, monitors)) await win.setPosition(new PhysicalPosition(saved.x, saved.y));
      if (saved.maximized) await win.maximize();
    } catch {
      // 戻せなくても、そのまま使える
    }
  }
  let last: SavedWindow | null = saved;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = async (): Promise<void> => {
    try {
      const maximized = await win.isMaximized();
      if (maximized || (await win.isMinimized())) {
        // 最大化・最小化のあいだは、大きさと位置を変えない（最大化の印だけ）
        if (last) {
          last = { ...last, maximized };
          setItem(KEY, JSON.stringify(last));
        }
        return;
      }
      const [pos, size] = await Promise.all([win.outerPosition(), win.innerSize()]);
      last = { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized: false };
      setItem(KEY, JSON.stringify(last));
    } catch {
      // 読めなければ、保存しない
    }
  };
  const later = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void save(), SAVE_DELAY_MS);
  };
  const stops = await Promise.all([win.onResized(later), win.onMoved(later)]);
  return () => {
    clearTimeout(timer);
    for (const stop of stops) stop();
  };
}
