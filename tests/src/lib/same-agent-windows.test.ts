import { assert, test } from 'vitest';

import * as Automerge from '@automerge/automerge';
import { encode } from '@msgpack/msgpack';
import { completed, get } from '@holochain-open-dev/stores';
import { AgentPubKey, encodeHashToBase64 } from '@holochain/client';
import { SessionStore, defaultConfig } from '@holochain-syn/store';

// One agent can have the same workspace open in several windows (in Moss:
// the tool's own tab and an asset view embedded in another tool). All of
// them receive every remote signal addressed to the agent. These tests run
// real SessionStores over an in-memory signal bus, with no conductor.

interface Doc {
  text: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(
  condition: () => boolean,
  what: string,
  timeoutMs = 5000
) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out: ' + what);
    await sleep(20);
  }
}

let nextKey = 1;
function fakeHash(prefix: number[]): Uint8Array {
  const hash = new Uint8Array(39);
  hash.set(prefix);
  hash[3] = nextKey++;
  return hash;
}
const fakeAgent = () => fakeHash([132, 32, 36]) as AgentPubKey;

/** The Web Locks and BroadcastChannels shared by the windows of one origin */
class FakeOrigin {
  private held = new Map<string, { owner: FakeWindow; release: () => void }>();
  private waiting = new Map<string, Array<() => void>>();
  private channels = new Map<string, Set<any>>();

  locksFor(win: FakeWindow) {
    const grant = (name: string, callback: (lock: object | null) => any) => {
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      this.held.set(name, { owner: win, release });
      const done = Promise.resolve(callback({ name }));
      // As in a browser: the request settles once the lock is free and the
      // next waiting request has it
      return Promise.race([done, released])
        .finally(() => {
          if (this.held.get(name)?.release === release) this.held.delete(name);
          this.waiting.get(name)?.shift()?.();
        })
        .then(() => done);
    };
    return {
      request: (
        name: string,
        options: { ifAvailable?: boolean; signal?: AbortSignal },
        callback: (lock: object | null) => any
      ): Promise<unknown> => {
        if (!this.held.has(name)) return grant(name, callback);
        if (options.ifAvailable) return Promise.resolve(callback(null));
        return new Promise((resolve, reject) => {
          const queue = this.waiting.get(name) ?? [];
          this.waiting.set(name, queue);
          const start = () => resolve(grant(name, callback));
          (start as any).win = win;
          queue.push(start);
          options.signal?.addEventListener('abort', () => {
            const at = queue.indexOf(start);
            if (at !== -1) queue.splice(at, 1);
            reject(new Error('AbortError'));
          });
        });
      },
    };
  }

  channelFor(win: FakeWindow) {
    return (name: string) => {
      const peers = this.channels.get(name) ?? new Set();
      this.channels.set(name, peers);
      const channel: any = {
        win,
        onmessage: null,
        postMessage: (data: unknown) => {
          if (!peers.has(channel) || win.dead) return;
          const copy = structuredClone(data);
          for (const other of peers) {
            if (other === channel) continue;
            setTimeout(() => {
              if (peers.has(other) && !other.win.dead)
                other.onmessage?.({ data: copy });
            }, 0);
          }
        },
        close: () => peers.delete(channel),
      };
      peers.add(channel);
      return channel;
    };
  }

  /** A window that waits for a lock disappears without any cleanup */
  crashWaiting(win: FakeWindow) {
    win.dead = true;
    for (const queue of this.waiting.values()) {
      for (const entry of [...queue]) {
        if ((entry as any).win === win) queue.splice(queue.indexOf(entry), 1);
      }
    }
  }

  /** The window disappears without running any cleanup */
  crash(win: FakeWindow) {
    win.dead = true;
    for (const [, lock] of this.held) {
      if (lock.owner === win) lock.release();
    }
  }
}

class Net {
  workspaceHash = fakeHash([132, 33, 36]);
  windows: FakeWindow[] = [];
  participants: AgentPubKey[] = [];
  sent: Record<string, number> = {};
  latencyMs = 5;
  /** Windows that tried to commit, with their text at that moment */
  commits: Array<{ win: FakeWindow; text: string }> = [];
  /** Whether a window's commit attempt hangs instead of failing */
  hangCommits = new Set<FakeWindow>();
  /** How many of the next joins fail */
  failJoins = 0;
  /** Delay of a window's join zome call */
  joinDelayMs = new Map<FakeWindow, number>();
  /** Called with each window as soon as it exists, before it joins */
  onWindow: ((win: FakeWindow) => void) | undefined;
  /** Signals stop flowing past this many, so a storm cannot hang the test */
  cap = 20000;
  total = 0;

  send(from: FakeWindow, recipients: AgentPubKey[], message: any) {
    if (from.dead) return;
    const type = message.payload.type;
    this.sent[type] = (this.sent[type] ?? 0) + 1;
    for (const recipient of recipients) {
      for (const win of this.windows) {
        if (win.dead || !sameKey(win.agent, recipient)) continue;
        if (sameKey(win.agent, from.agent)) continue;
        if (++this.total > this.cap) return;
        const signal = structuredClone({
          type: 'SessionMessage',
          provenance: from.agent,
          message,
        });
        setTimeout(() => {
          if (!win.dead) for (const l of win.listeners) l(signal);
        }, this.latencyMs);
      }
    }
  }
}

const sameKey = (a: Uint8Array, b: Uint8Array) =>
  encodeHashToBase64(a) === encodeHashToBase64(b);

class FakeWindow {
  dead = false;
  listeners = new Set<(signal: any) => void>();
  session!: SessionStore<Doc, {}>;

  constructor(
    public net: Net,
    public agent: AgentPubKey,
    public origin: FakeOrigin
  ) {
    net.windows.push(this);
  }

  get synClient() {
    const win = this;
    const net = this.net;
    return {
      client: { myPubKey: this.agent },
      onSignal(listener: (signal: any) => void) {
        win.listeners.add(listener);
        return () => win.listeners.delete(listener);
      },
      async sendMessage(recipients: AgentPubKey[], message: any) {
        net.send(win, recipients, message);
      },
      async joinWorkspaceSession() {
        if (net.joinDelayMs.has(win)) await sleep(net.joinDelayMs.get(win)!);
        if (net.failJoins > 0) {
          net.failJoins -= 1;
          throw new Error('join failed');
        }
        const before = [...net.participants];
        if (!before.some(p => sameKey(p, win.agent))) {
          net.participants.push(win.agent);
          net.send(win, before, { workspace_hash: net.workspaceHash, payload: { type: 'JoinSession' } });
        }
        return before;
      },
      async leaveWorkspaceSession() {
        net.participants = net.participants.filter(
          p => !sameKey(p, win.agent)
        );
        net.send(win, net.participants, { workspace_hash: net.workspaceHash, payload: { type: 'LeaveSession' } });
      },
      async getWorkspaceSessionParticipants() {
        return net.participants.map(target => ({ target }));
      },
      async createCommit() {
        net.commits.push({ win, text: win.text() });
        if (net.hangCommits.has(win)) await new Promise(() => {});
        throw new Error('this harness has no commits');
      },
    };
  }

  text(): string {
    return get(this.session.state).text;
  }

  type(char = 'x') {
    this.session.change(state => {
      Automerge.splice(state as any, ['text'], 0, 0, char);
    });
  }
}

class World {
  net = new Net();
  workspaceHash = this.net.workspaceHash;
  private base = Automerge.save(Automerge.from<Doc>({ text: 'base ' }));

  async open(agent: AgentPubKey, origin = new FakeOrigin(), coordinate = true) {
    const win = new FakeWindow(this.net, agent, origin);
    this.net.onWindow?.(win);
    const base = this.base;
    const workspaceStore = {
      workspaceHash: this.workspaceHash,
      documentStore: {
        synStore: { client: win.synClient },
        documentHash: this.workspaceHash,
        record: completed({ entry: { initial_state: encode(base) } }),
      },
      tip: completed(undefined),
      latestSnapshot: completed({ text: 'base ' }),
      getCurrentTipGroups: async () => [],
    };
    win.session = await SessionStore.joinSession<Doc, {}>(
      workspaceStore as any,
      () => {},
      {
        ...defaultConfig(),
        heartbeatInterval: 100,
        newPeersDiscoveryInterval: 400,
        // no commits: the harness has no DHT
        commitStrategy: {
          CommitEveryNMs: 60 * 60 * 1000,
          CommitEveryNDeltas: undefined,
          SnapshotEveryNCommits: 20,
        },
        windowCoordination: coordinate && {
          locks: origin.locksFor(win),
          openChannel: origin.channelFor(win),
        },
      } as any
    );
    return win;
  }
}

async function typeTogether(windows: FakeWindow[], keystrokes: number) {
  for (let i = 0; i < keystrokes; i++) {
    for (const w of windows) w.type();
    await sleep(20);
  }
}

test('two windows of one agent do not start a sync storm, and both stay current', async () => {
  const world = new World();
  const alice = fakeAgent();
  const aliceOrigin = new FakeOrigin();
  const a1 = await world.open(alice, aliceOrigin);
  const a2 = await world.open(alice, aliceOrigin);
  const b = await world.open(fakeAgent());
  const c = await world.open(fakeAgent());
  const all = [a1, a2, b, c];
  await sleep(300);

  const before = world.net.sent.SyncReq ?? 0;
  await typeTogether(all, 50);
  await sleep(1000);

  const syncReqs = (world.net.sent.SyncReq ?? 0) - before;
  const changeNotices = world.net.sent.ChangeNotice ?? 0;
  console.log(`coordinated windows: ${syncReqs} SyncReq, ${changeNotices} ChangeNotice`);
  assert.isAtMost(
    syncReqs,
    changeNotices,
    `${syncReqs} SyncReq for ${changeNotices} ChangeNotice`
  );
  assert.isBelow(world.net.total, world.net.cap, 'signal cap reached');

  const expected = 'base '.length + all.length * 50;
  for (const w of all) assert.equal(w.text().length, expected);
  assert.equal(new Set(all.map(w => w.text())).size, 1);
}, 30000);

test('without window coordination the rate limit still bounds the storm', async () => {
  const world = new World();
  const alice = fakeAgent();
  const a1 = await world.open(alice, undefined, false);
  const a2 = await world.open(alice, undefined, false);
  const b = await world.open(fakeAgent());
  const c = await world.open(fakeAgent());
  await sleep(300);

  const before = world.net.sent.SyncReq ?? 0;
  const start = Date.now();
  await typeTogether([a1, a2, b, c], 50);
  const seconds = (Date.now() - start) / 1000;

  // 4 windows, each syncing with 2 peers at 4 messages per second after a
  // burst of 4
  const limit = 4 * 2 * (4 + 4 * seconds);
  const syncReqs = (world.net.sent.SyncReq ?? 0) - before;
  console.log(`uncoordinated windows: ${syncReqs} SyncReq in ${seconds.toFixed(1)} s`);
  assert.isAtMost(syncReqs, limit);
}, 30000);

test('exactly one window of an agent owns the session', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  assert.isTrue(a1.session.isOwner);
  assert.isFalse(a2.session.isOwner);
});

test('a follower window takes over when the owner window disappears', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  await sleep(200);

  a1.type('1');
  a2.type('2');
  await waitUntil(() => a2.text() === a1.text() && a1.text().length === 7, 'windows agree');
  origin.crash(a1);
  await waitUntil(() => a2.session.isOwner, 'second window owns the session');

  // Nothing was committed: a newcomer can only get the text from a sync
  // exchange, and only an owner answers those
  const b = await world.open(fakeAgent());
  await waitUntil(() => b.text() === a2.text(), 'newcomer synced with the new owner');
}, 20000);

test('an owner that leaves hands over without telling peers the agent left', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  const b = await world.open(fakeAgent());
  await sleep(300);

  await a1.session.leaveSession();
  await waitUntil(() => a2.session.isOwner, 'second window owns the session');
  assert.equal(world.net.sent.LeaveSession ?? 0, 0);

  b.type('b');
  a2.type('a');
  await waitUntil(() => a2.text() === b.text() && b.text().length === 7, 'texts agree');
}, 20000);

test('replies to a flood of sync requests are rate limited', async () => {
  const world = new World();
  const a = await world.open(fakeAgent());
  const flooder = new FakeWindow(world.net, fakeAgent(), new FakeOrigin());
  world.net.participants.push(flooder.agent);
  world.net.send(flooder, [a.agent], { workspace_hash: world.workspaceHash, payload: { type: 'JoinSession' } });
  await sleep(100);

  let doc = Automerge.from<Doc>({ text: 'other' });
  const before = world.net.sent.SyncReq ?? 0;
  for (let i = 0; i < 200; i++) {
    doc = Automerge.change(doc, d => {
      d.text = 'other ' + i;
    });
    const [, syncMessage] = Automerge.generateSyncMessage(
      doc,
      Automerge.initSyncState()
    );
    world.net.send(flooder, [a.agent], {
      workspace_hash: world.workspaceHash,
      payload: { type: 'SyncReq', sync_message: encode(syncMessage) },
    });
  }
  await sleep(600);
  // 200 of those are the flooder's own
  const replies = (world.net.sent.SyncReq ?? 0) - before - 200;
  assert.isAtMost(replies, 10, `${replies} replies`);
}, 20000);

test('changes made in one tick travel in one notice, and an empty change sends none', async () => {
  const world = new World();
  const a = await world.open(fakeAgent());
  const b = await world.open(fakeAgent());
  await sleep(200);

  const before = world.net.sent.ChangeNotice ?? 0;
  a.session.change(() => {});
  await sleep(50);
  assert.equal((world.net.sent.ChangeNotice ?? 0) - before, 0);

  a.type('1');
  a.type('2');
  await waitUntil(() => b.text() === a.text() && b.text().length === 7, 'peer has both');
  assert.equal((world.net.sent.ChangeNotice ?? 0) - before, 1);
});

test('a follower commits through the owner and waits for the result', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  await sleep(200);

  a2.type('f');
  // The harness rejects every commit: the error proves the follower
  // waited for the owner's attempt
  const error = await a2.session.commitChanges().catch(e => e);
  assert.match(String(error), /no commits/);
  assert.equal(world.net.commits.length, 1);
  assert.equal(world.net.commits[0].win, a1);
  assert.equal(world.net.commits[0].text, 'fbase ');
}, 20000);

test("a follower's pending commit moves to the new owner", async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  await sleep(200);

  world.net.hangCommits.add(a1);
  a2.type('f');
  const commit = a2.session.commitChanges().catch(e => e);
  await waitUntil(() => world.net.commits.length === 1, 'owner started the commit');
  origin.crash(a1);

  const error = await commit;
  assert.match(String(error), /no commits/);
  assert.isTrue(a2.session.isOwner);
  assert.equal(world.net.commits.length, 2);
  assert.equal(world.net.commits[1].win, a2);
}, 20000);

test('a failed join does not keep the lock', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  world.net.failJoins = 1;
  const error = await world.open(alice, origin).catch(e => e);
  assert.match(String(error), /join failed/);

  const a1 = await world.open(alice, origin);
  assert.isTrue(a1.session.isOwner);
});

test('a commit requested while the owner is still joining is not lost', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  world.net.onWindow = win => {
    world.net.onWindow = undefined;
    world.net.joinDelayMs.set(win, 300);
  };
  const opening = world.open(alice, origin);
  await sleep(20);
  const a2 = await world.open(alice, origin);
  assert.isFalse(a2.session.isOwner);

  a2.type('f');
  const commit = a2.session.commitChanges().catch(e => e);
  const a1 = await opening;
  const error = await commit;
  assert.match(String(error), /no commits/);
  assert.equal(world.net.commits[0].win, a1);
}, 20000);

test('when both windows leave at once, the agent leaves the session', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  const b = await world.open(fakeAgent());
  await sleep(300);
  b.type('b');
  await sleep(100);

  await Promise.all([a1.session.leaveSession(), a2.session.leaveSession()]);
  assert.equal(world.net.sent.LeaveSession ?? 0, 1);
  assert.isFalse(world.net.participants.some(p => sameKey(p, alice)));
}, 20000);

test('the owner leaves the session when a follower window crashed', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  await world.open(fakeAgent());
  await sleep(300);

  origin.crashWaiting(a2);
  await a1.session.leaveSession();
  assert.equal(world.net.sent.LeaveSession ?? 0, 1);
}, 20000);

test('a commit in flight when the owner leaves reaches the other window', async () => {
  const world = new World();
  const alice = fakeAgent();
  const origin = new FakeOrigin();
  const a1 = await world.open(alice, origin);
  const a2 = await world.open(alice, origin);
  // An active peer: the owner then does not commit as part of leaving
  const b = await world.open(fakeAgent());
  await sleep(200);
  b.type('b');
  await sleep(100);

  // Stands in for the commit broadcast: it must still reach a2
  const seen: string[] = [];
  const channel = (a2.session as any)._channel;
  const handle = channel.onmessage;
  channel.onmessage = (event: any) => {
    seen.push(event.data.type);
    handle(event);
  };
  let finish!: () => void;
  (a1.session as any)._commitQueue = new Promise<void>(resolve => (finish = resolve)).then(
    () => (a1.session as any).postToWindows({ type: 'hello' })
  );
  const leaving = a1.session.leaveSession();
  await sleep(100);
  assert.isFalse(a2.session.isOwner, 'the lock is kept while the commit runs');
  seen.length = 0;
  finish();
  await leaving;
  await waitUntil(() => a2.session.isOwner, 'second window owns the session');
  await waitUntil(() => seen.includes('hello'), 'the message of the commit arrived');
}, 20000);
