// One agent can have the same workspace open in several windows of one
// origin (browser tabs, or in Moss a tool's own tab plus an asset view
// embedded elsewhere). Every window receives every remote signal addressed
// to the agent, while peers keep a single sync state per agent: if each
// window ran a full session they would all answer every sync message and
// the exchange would never settle (a signal storm). Instead exactly one
// window, the owner, speaks the peer protocol for the agent. It is the
// holder of a Web Lock. The other windows are followers that stay
// editable and keep up with the owner over a BroadcastChannel.

/** Structural slice of navigator.locks */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: object | null) => unknown
  ): Promise<unknown>;
}

/** Structural slice of BroadcastChannel */
export interface WindowChannelLike {
  postMessage(data: unknown): void;
  close(): void;
  onmessage: ((event: { data: any }) => void) | null;
}

export interface WindowCoordination {
  locks: LockManagerLike;
  openChannel: (name: string) => WindowChannelLike;
}

/** The browser's own Web Locks and BroadcastChannel, when it has both */
export function defaultWindowCoordination(): WindowCoordination | undefined {
  const g = globalThis as any;
  const locks = g.navigator?.locks as LockManagerLike | undefined;
  if (!locks || typeof g.BroadcastChannel !== 'function') return undefined;
  return {
    locks,
    openChannel: name => new g.BroadcastChannel(name) as WindowChannelLike,
  };
}

/**
 * Tries to take the lock without waiting. Resolves with a function that
 * releases it, or with undefined when another window holds it or waits
 * for it. The release function resolves once the lock is really free. A
 * failing lock manager counts as acquired: the session then behaves as it
 * did before window coordination existed.
 */
export function tryAcquireLock(
  locks: LockManagerLike,
  name: string
): Promise<(() => Promise<void>) | undefined> {
  return new Promise(resolve => {
    const held: Promise<unknown> = locks
      .request(name, { ifAvailable: true }, lock => {
        if (!lock) {
          resolve(undefined);
          return undefined;
        }
        return new Promise<void>(release =>
          resolve(async () => {
            release();
            await held;
          })
        );
      })
      .catch(error => {
        console.warn('syn: Web Locks unavailable, not coordinating windows:', error);
        resolve(async () => {});
      });
  });
}

/** What the windows of one agent tell each other about one workspace */
export type WindowMessage = { from: string; to?: string } & (
  | { type: 'hello' }
  | { type: 'bye' }
  | {
      type: 'change';
      stateChanges: Uint8Array[];
      ephemeralChanges: Uint8Array[];
    }
  | {
      type: 'sync';
      syncMessage?: Uint8Array;
      ephemeralSyncMessage?: Uint8Array;
    }
  | { type: 'commit'; record: unknown }
  /** A follower asks the owner to commit on its behalf */
  /** `heads`: the state the commit must contain */
  | { type: 'commit-request'; id: string; heads: string[]; meta?: unknown }
  /** The owner's answer to the commit-request `id` */
  | { type: 'commit-done'; id: string; error?: string }
  /** Sent by a window that just became the owner */
  | { type: 'owner' }
);

/**
 * Runs `run` at most `burst` times in a row and then once per `intervalMs`.
 * Requests made while no run is allowed collapse into a single later run,
 * so any number of triggers costs a bounded number of messages.
 */
export class CoalescingLimiter {
  private tokens: number;
  private refilledAt = Date.now();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private burst: number,
    private intervalMs: number,
    private run: () => void
  ) {
    this.tokens = burst;
  }

  request() {
    if (this.timer !== undefined) return;
    const now = Date.now();
    const gained = Math.floor((now - this.refilledAt) / this.intervalMs);
    if (gained > 0) {
      this.tokens = Math.min(this.burst, this.tokens + gained);
      this.refilledAt = this.tokens === this.burst ? now : this.refilledAt + gained * this.intervalMs;
    }
    if (this.tokens > 0) {
      if (this.tokens === this.burst) this.refilledAt = now;
      this.tokens -= 1;
      this.run();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.request();
    }, Math.max(1, this.refilledAt + this.intervalMs - now));
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
