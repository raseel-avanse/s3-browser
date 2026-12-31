import { describe, it, expect, beforeEach } from 'vitest';
import { SignInThrottle } from './signin-throttle';

const MINUTE = 60_000;
let clock: number;
let throttle: SignInThrottle;

beforeEach(() => {
  clock = 1_000_000;
  throttle = new SignInThrottle(10_000, () => clock);
});

/** One attempt the directory refuses; false when it never got that far. */
function reject(name: string, target = throttle): boolean {
  const attempt = target.reserve(name);
  attempt?.rejected();
  attempt?.release();
  return attempt !== null;
}

/** Whether an attempt would be let through, without counting anything. */
function allowed(name: string, target = throttle): boolean {
  const attempt = target.reserve(name);
  attempt?.release();
  return attempt !== null;
}

const rejectTimes = (name: string, times: number, target = throttle) => {
  for (let i = 0; i < times; i++) reject(name, target);
};

describe('SignInThrottle', () => {
  it('blocks a name after five rejections, ignoring case', () => {
    for (const name of ['jsmith', 'JSmith', 'JSMITH', 'jsmith', 'Jsmith']) expect(reject(name)).toBe(true);
    expect(allowed('jsmith')).toBe(false);
    expect(allowed('other')).toBe(true);
  });

  it('lifts the block after 15 minutes', () => {
    rejectTimes('jsmith', 5);
    clock += 15 * MINUTE - 1;
    expect(allowed('jsmith')).toBe(false);
    clock += 1;
    expect(allowed('jsmith')).toBe(true);
  });

  it('counts rejections over a sliding 15 minutes', () => {
    reject('jsmith');
    clock += 10 * MINUTE;
    rejectTimes('jsmith', 3);
    clock += 6 * MINUTE; // the first one is now older than 15 minutes
    reject('jsmith');
    expect(allowed('jsmith')).toBe(true);
    reject('jsmith'); // five within the last 15 minutes
    expect(allowed('jsmith')).toBe(false);
  });

  it('lets no more than five attempts run at once', () => {
    const attempts = Array.from({ length: 8 }, () => throttle.reserve('jsmith'));
    expect(attempts.filter(Boolean)).toHaveLength(5);
    for (const attempt of attempts) {
      attempt?.rejected();
      attempt?.release();
    }
    expect(allowed('jsmith')).toBe(false);
  });

  it('counts attempts in progress together with earlier rejections', () => {
    rejectTimes('jsmith', 4);
    const running = throttle.reserve('jsmith');
    expect(running).not.toBeNull();
    expect(throttle.reserve('jsmith')).toBeNull();
    running!.release(); // ended without a result, for instance unreachable
    expect(allowed('jsmith')).toBe(true);
  });

  it('clears the count when a password is accepted', () => {
    rejectTimes('jsmith', 4);
    const attempt = throttle.reserve('jsmith')!;
    attempt.accepted();
    attempt.release();
    rejectTimes('jsmith', 4);
    expect(allowed('jsmith')).toBe(true);
  });

  it('drops the unblocked name with the fewest failures when full', () => {
    const small = new SignInThrottle(3, () => clock);
    rejectTimes('blocked', 5, small);
    rejectTimes('four', 4, small);
    rejectTimes('one', 1, small);

    reject('new', small); // takes the place of 'one'

    expect(allowed('blocked', small)).toBe(false);
    reject('four', small);
    expect(allowed('four', small)).toBe(false);
  });

  it('refuses a new name only when every entry is blocked or being checked', () => {
    const small = new SignInThrottle(2, () => clock);
    rejectTimes('first', 5, small);
    const running = small.reserve('second')!;
    expect(small.reserve('third')).toBeNull();
    running.release();
    expect(allowed('third', small)).toBe(true);
  });
});
