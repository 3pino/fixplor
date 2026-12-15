import { describe, expect, it } from 'vitest';
import { verticalDelta } from './scrollVertical';

const view = { top: 100, bottom: 300 };

describe('verticalDelta', () => {
  it('does nothing for an item that is already visible', () => {
    expect(verticalDelta({ top: 120, bottom: 150 }, view, 'nearest')).toBe(0);
  });

  it('scrolls up by the part above the view', () => {
    expect(verticalDelta({ top: 80, bottom: 110 }, view, 'nearest')).toBe(-20);
  });

  it('scrolls down by the part below the view', () => {
    expect(verticalDelta({ top: 290, bottom: 320 }, view, 'nearest')).toBe(20);
  });

  it('aligns the top of an item taller than the view', () => {
    expect(verticalDelta({ top: 150, bottom: 450 }, view, 'nearest')).toBe(50);
  });

  it('centres an item', () => {
    // The item's centre is at 330, the view's at 200
    expect(verticalDelta({ top: 310, bottom: 350 }, view, 'center')).toBe(130);
  });
});
