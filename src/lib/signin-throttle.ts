/**
 * Limit on wrong directory passwords per name, so guessing here cannot run up
 * the directory's own lockout count. Held in process memory: it assumes one
 * application instance and starts again after a restart.
 */

const WINDOW_MS = 15 * 60 * 1000;
const BLOCK_MS = 15 * 60 * 1000;
const MAX_REJECTIONS = 5;
const MAX_NAMES = 10_000;

interface Entry {
  /** Times of the rejections in the last 15 minutes. */
  rejections: number[];
  inProgress: number;
  blockedUntil: number;
}

/** One attempt that may go to the directory. */
export interface Attempt {
  /** The directory refused the password: counts towards the limit. */
  rejected(): void;
  /** The directory accepted the password: clears the count. */
  accepted(): void;
  /** Always call when the attempt ends, however it ends. */
  release(): void;
}

export class SignInThrottle {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly maxNames = MAX_NAMES,
    private readonly now: () => number = Date.now
  ) {}

  /** Null when the name is over the limit: do not contact the directory. */
  reserve(username: string): Attempt | null {
    const key = username.toLowerCase();
    let entry = this.entries.get(key);

    if (entry) {
      this.prune(entry);
      if (entry.blockedUntil || entry.rejections.length + entry.inProgress >= MAX_REJECTIONS) return null;
    } else {
      if (this.entries.size >= this.maxNames && !this.makeRoom()) return null;
      entry = { rejections: [], inProgress: 0, blockedUntil: 0 };
      this.entries.set(key, entry);
    }

    const reserved = entry;
    reserved.inProgress += 1;
    let released = false;

    return {
      rejected: () => {
        this.prune(reserved);
        reserved.rejections.push(this.now());
        if (reserved.rejections.length >= MAX_REJECTIONS) {
          reserved.blockedUntil = this.now() + BLOCK_MS;
          reserved.rejections = [];
        }
      },
      accepted: () => {
        reserved.rejections = [];
        reserved.blockedUntil = 0;
      },
      release: () => {
        if (released) return;
        released = true;
        reserved.inProgress -= 1;
        if (this.isIdle(reserved) && this.entries.get(key) === reserved) this.entries.delete(key);
      },
    };
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(entry: Entry): void {
    const now = this.now();
    entry.rejections = entry.rejections.filter((at) => at > now - WINDOW_MS);
    if (entry.blockedUntil <= now) entry.blockedUntil = 0;
  }

  private isIdle(entry: Entry): boolean {
    return !entry.inProgress && !entry.blockedUntil && entry.rejections.length === 0;
  }

  /**
   * Remove expired entries; if the table is still full, drop the unblocked name
   * with the fewest failures. False when every name is blocked or being checked.
   */
  private makeRoom(): boolean {
    let victim: string | undefined;
    let fewest = Infinity;

    for (const [key, entry] of this.entries) {
      this.prune(entry);
      if (this.isIdle(entry)) {
        this.entries.delete(key);
      } else if (!entry.blockedUntil && !entry.inProgress && entry.rejections.length < fewest) {
        victim = key;
        fewest = entry.rejections.length;
      }
    }

    if (this.entries.size < this.maxNames) return true;
    return victim !== undefined && this.entries.delete(victim);
  }
}

export const signInThrottle = new SignInThrottle();
