import { matchesHotkey, matchesMouse, registerHotkeySequences } from '@3pino/app-kit-web/core/hotkeys';
import { read, write } from './settings.svelte';
import { addKey, COMMANDS, effectiveKeys, explorerKeymap, findConflicts, overrideOf, parseOverrides, removeKey, type CommandId, type Overrides } from './hotkeys';

// ホットキーの設定（各デバイスに保存する）。変えた分だけを保存する。

const KEY = 'fixplor.hotkeys';

class Hotkeys {
  #over = $state.raw<Overrides>(parseOverrides(read(KEY)));
  /** 設定で、新しいホットキーを記録しているあいだは、ほかの操作を働かせない */
  recording = $state(false);

  constructor() {
    this.#syncSequences();
  }
  /** 連続のキー（`G H`）を、土台に登録する（1 回のキー `H` より先に当てるため。設定が変わるたびに） */
  #syncSequences(): void {
    registerHotkeySequences(COMMANDS.flatMap((c) => effectiveKeys(c.id, this.#over)));
  }
  /** 保存した値を読み直す（テストで、保存を差し替えたあとに使う） */
  reload(): void {
    this.#over = parseOverrides(read(KEY));
    this.#syncSequences();
  }
  keys(id: CommandId): readonly string[] {
    return effectiveKeys(id, this.#over);
  }
  isCustom(id: CommandId): boolean {
    return this.#over[id] !== undefined;
  }
  matches(ev: KeyboardEvent, id: CommandId): boolean {
    return matchesHotkey(ev, this.keys(id));
  }
  matchesMouse(ev: MouseEvent, id: CommandId): boolean {
    return matchesMouse(ev, this.keys(id));
  }
  get keymap() {
    return explorerKeymap(this.#over);
  }
  get conflicts() {
    return findConflicts(this.#over);
  }

  set(id: CommandId, list: readonly string[]): void {
    const { [id]: _old, ...rest } = this.#over;
    const o = overrideOf(id, list);
    this.#over = o === null ? rest : { ...rest, [id]: o };
    write(KEY, JSON.stringify(this.#over));
    this.#syncSequences();
  }
  add(id: CommandId, key: string): void {
    this.set(id, addKey(this.keys(id), key));
  }
  remove(id: CommandId, key: string): void {
    this.set(id, removeKey(this.keys(id), key));
  }
  reset(id: CommandId): void {
    const { [id]: _old, ...rest } = this.#over;
    this.#over = rest;
    write(KEY, JSON.stringify(this.#over));
    this.#syncSequences();
  }
}

export const hotkeys = new Hotkeys();
