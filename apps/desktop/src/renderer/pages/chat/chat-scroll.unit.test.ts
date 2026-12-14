import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canScrollVertically,
  forwardRailWheel,
  normalizeWheelDeltaY,
  resolveFollowBottom,
} from './chat-scroll.js';

test('normalizeWheelDeltaY handles pixel, line, and page wheel modes', () => {
  assert.equal(normalizeWheelDeltaY(32, 0, 500), 32);
  assert.equal(normalizeWheelDeltaY(-3, 1, 500), -48);
  assert.equal(normalizeWheelDeltaY(1, 2, 600), 600);
});

test('forwards wheel from turn navigation padding to chat scroller when navigation cannot scroll', () => {
  const scroller = { scrollTop: 120, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 0, scrollHeight: 80, clientHeight: 80 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 45,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, true);
  assert.equal(prevented, true);
  assert.equal(stopped, 1);
  assert.equal(scroller.scrollTop, 165);
});

test('does not forward wheel when pointer is over a turn marker button or preview control, even when navigation has nothing to scroll', () => {
  const scroller = { scrollTop: 120, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 0, scrollHeight: 80, clientHeight: 80 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 45,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      targetOnControl: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, false);
  assert.equal(prevented, false);
  assert.equal(stopped, 0);
  assert.equal(scroller.scrollTop, 120);
});

test('keeps native navigation scroll when navigation still has room in that direction', () => {
  const scroller = { scrollTop: 200, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 40, scrollHeight: 900, clientHeight: 400 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 60,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, false);
  assert.equal(prevented, false);
  assert.equal(stopped, 0);
  assert.equal(scroller.scrollTop, 200);
});

test('chains wheel to chat scroller when scrollable navigation hits top or bottom boundary', () => {
  const scroller = { scrollTop: 300, scrollHeight: 1600, clientHeight: 600 };
  const atTop = { scrollTop: 0, scrollHeight: 900, clientHeight: 400 };
  const atBottomSubpixel = { scrollTop: 499.5, scrollHeight: 900, clientHeight: 400 };

  assert.equal(canScrollVertically(atTop, -10), false);
  assert.equal(canScrollVertically(atBottomSubpixel, 10), false);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: -25,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      atTop,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 275);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 40,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      atBottomSubpixel,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 315);
});

test('forwards wheel from outer rail blank area even when navigation can scroll, and ignores pinch or horizontal gestures', () => {
  const scroller = { scrollTop: 100, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 40, scrollHeight: 900, clientHeight: 400 };

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 50,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: false,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 150);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 50,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: true,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    false,
  );

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 5,
        deltaX: 30,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    false,
  );
  assert.equal(scroller.scrollTop, 150);
});

test('resolveFollowBottom disengages on upward scroll, including sub-pixel steps and layout growth', () => {
  const previous = { scrollTop: 2300, scrollHeight: 3100, clientHeight: 800 };

  assert.equal(
    resolveFollowBottom(previous, { scrollTop: 2100, scrollHeight: 3135, clientHeight: 800 }, true),
    false,
  );
  assert.equal(
    resolveFollowBottom(previous, { scrollTop: 2280, scrollHeight: 3100, clientHeight: 800 }, true),
    false,
  );
  // Single 0.5px Retina upward scroll step from the bottom edge disengages immediately.
  assert.equal(
    resolveFollowBottom(
      previous,
      { scrollTop: 2299.5, scrollHeight: 3100, clientHeight: 800 },
      true,
    ),
    false,
  );
});

test('resolveFollowBottom keeps following on layout growth, bottom clamping, and rubber-band bounce', () => {
  const previous = { scrollTop: 2300, scrollHeight: 3100, clientHeight: 800 };

  // Content grew without user scrolling upward.
  assert.equal(
    resolveFollowBottom(previous, { scrollTop: 2300, scrollHeight: 3160, clientHeight: 800 }, true),
    true,
  );
  // Content shrank (e.g. progress bubble unmounted) and browser clamped scrollTop to the new bottom.
  assert.equal(
    resolveFollowBottom(previous, { scrollTop: 2267, scrollHeight: 3067, clientHeight: 800 }, true),
    true,
  );
  // Content shrank while the user was already scrolled up does not re-engage following.
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 2280, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 2267, scrollHeight: 3067, clientHeight: 800 },
      false,
    ),
    false,
  );
  // macOS bottom overscroll bounce returning across frames from beyond maxScroll to the bottom edge.
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 2315, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 2308, scrollHeight: 3100, clientHeight: 800 },
      true,
    ),
    true,
  );
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 2308, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 2300, scrollHeight: 3100, clientHeight: 800 },
      true,
    ),
    true,
  );
  // Welcome screen before content overflows stays ready to follow the first reply.
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
      { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
      true,
    ),
    true,
  );
});

test('resolveFollowBottom re-engages only when scrolling back near the bottom', () => {
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 1500, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 1500, scrollHeight: 3200, clientHeight: 800 },
      false,
    ),
    false,
  );
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 1500, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 1900, scrollHeight: 3100, clientHeight: 800 },
      false,
    ),
    false,
  );
  assert.equal(
    resolveFollowBottom(
      { scrollTop: 2240, scrollHeight: 3100, clientHeight: 800 },
      { scrollTop: 2270, scrollHeight: 3100, clientHeight: 800 },
      false,
    ),
    true,
  );
});
