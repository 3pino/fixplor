// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { captureSlideSnapshot, dirSlideDirection, runSlideTransition } from './slideAnim';

describe('階層移動のスライドアニメーション', () => {
  it('親子関係から移動方向を判定する', () => {
    expect(dirSlideDirection('C:', 'C:/Users/me/Desktop')).toBe(1);
    expect(dirSlideDirection('C:/Users/me/Desktop', 'C:')).toBe(-1);
    expect(dirSlideDirection('D:', 'C:/Users/me/Desktop')).toBe(0);
    expect(dirSlideDirection('a', 'a')).toBe(0);
  });

  it('ホスト自体は動かさず、対象要素だけをスライドし、ゴーストはオーバーレイ内に収める', () => {
    const host = document.createElement('div');
    const target = document.createElement('ul');
    target.innerHTML = '<li>item</li>';
    host.appendChild(target);
    document.body.appendChild(host);

    const hostAnimate = vi.fn();
    const targetAnimate = vi.fn(() => ({ onfinish: null as (() => void) | null, oncancel: null as (() => void) | null, cancel: vi.fn() }));
    const ghostAnimate = vi.fn(() => ({ onfinish: null as (() => void) | null, oncancel: null as (() => void) | null, cancel: vi.fn() }));
    (host as unknown as { animate: unknown }).animate = hostAnimate;
    (target as unknown as { animate: unknown }).animate = targetAnimate;

    const snap = captureSlideSnapshot(host, target)!;
    expect(snap).not.toBeNull();
    (snap.ghost as unknown as { animate: unknown }).animate = ghostAnimate;

    runSlideTransition(host, target, snap, 1);

    expect(hostAnimate).not.toHaveBeenCalled();
    expect(targetAnimate).toHaveBeenCalledTimes(1);
    expect(ghostAnimate).toHaveBeenCalledTimes(1);
    const overlay = host.querySelector<HTMLElement>('[aria-hidden="true"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.style.overflow).toBe('hidden');
    expect(overlay!.contains(snap.ghost)).toBe(true);
    expect(host.style.position).toBe('relative');

    // 両方のアニメーションが終わったらオーバーレイを外す
    ghostAnimate.mock.results[0].value.onfinish?.();
    expect(host.querySelector('[aria-hidden="true"]')).not.toBeNull();
    targetAnimate.mock.results[0].value.onfinish?.();
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(host.style.position).toBe('');
    expect(host.style.overflowX).toBe('');
    expect(host.style.overflowY).toBe('');
    host.remove();
  });

  it('遷移中もスクロールバーの設定を変えない', () => {
    const host = document.createElement('div');
    const target = document.createElement('ul');
    host.appendChild(target);
    document.body.appendChild(host);

    host.style.overflowX = 'auto';
    host.style.overflowY = 'scroll';

    const targetAnimate = vi.fn(() => ({ onfinish: null as (() => void) | null, oncancel: null as (() => void) | null, cancel: vi.fn() }));
    const ghostAnimate = vi.fn(() => ({ onfinish: null as (() => void) | null, oncancel: null as (() => void) | null, cancel: vi.fn() }));
    (target as unknown as { animate: unknown }).animate = targetAnimate;

    const snap = captureSlideSnapshot(host, target)!;
    (snap.ghost as unknown as { animate: unknown }).animate = ghostAnimate;

    runSlideTransition(host, target, snap, 1);

    expect(targetAnimate).toHaveBeenCalledWith([{ opacity: 0.45 }, { opacity: 1 }], expect.anything());
    expect(host.style.overflowX).toBe('auto');
    expect(host.style.overflowY).toBe('scroll');

    const overlay = host.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    expect(overlay.style.width).toBe('100%');
    expect(overlay.style.height).toBe('100%');

    ghostAnimate.mock.results[0].value.onfinish?.();
    expect(host.style.overflowX).toBe('auto');
    targetAnimate.mock.results[0].value.onfinish?.();
    expect(host.style.overflowX).toBe('auto');
    expect(host.style.overflowY).toBe('scroll');
    host.remove();
  });
});
