import { Commit, CommitState, SessionMessage } from '@holochain-syn/client';
import {
  EntryRecord,
  HashType,
  retype,
} from '@holochain-open-dev/utils';
import {
  Readable,
  get,
  derived,
  Writable,
  writable,
} from '@holochain-open-dev/stores';
import { decode, encode } from '@msgpack/msgpack';
import * as Automerge from '@automerge/automerge';
import { ActionHash, encodeHashToBase64, AgentPubKey, AgentPubKeyMap, Record } from '@holochain/client';
import isEqual from 'lodash-es/isEqual.js';
import { toPromise } from '@holochain-open-dev/stores';

import { SynConfig } from './config.js';
import { WorkspaceStore } from './workspace-store.js';
import { stateFromCommit, stateFromDocument } from './syn-store.js';
import {
  applyAvailableChanges,
  freeDoc,
  freeDocLater,
  hasParkedChanges,
  rebuildConsistent,
  stripParked,
} from './automerge-safe.js';
import {
  CoalescingLimiter,
  WindowChannelLike,
  WindowCoordination,
  WindowMessage,
  defaultWindowCoordination,
  tryAcquireLock,
} from './window-coordination.js';

// A window of this agent that stays silent for this many heartbeat
// intervals is forgotten
const WINDOW_TIMEOUT_HEARTBEATS = 5;

type SyncStates = { state: Automerge.SyncState; ephemeral: Automerge.SyncState };

const freshSyncStates = (): SyncStates => ({
  state: Automerge.initSyncState(),
  ephemeral: Automerge.initSyncState(),
});

interface WindowSetup {
  coordination: WindowCoordination | undefined;
  /** Names both the lock and the channel */
  name: string;
  /** Releases the lock; undefined when another window holds it */
  release: (() => Promise<void>) | undefined;
}

// Bounds for the buffer of remote changes whose dependencies haven't
// arrived yet (see _pendingRemoteChanges). Expired or overflowing entries
// are simply dropped: the sync protocol and the commit flow re-deliver
// anything that matters.
const MAX_PENDING_REMOTE_CHANGES = 500;
const PENDING_REMOTE_CHANGE_TTL_MS = 30_000;

// How long leaveSession waits for an in-flight commit to finish before
// giving up on freeing the session documents (see leaveSession)
const LEAVE_COMMIT_DRAIN_TIMEOUT_MS = 15_000;

const commitDepth = (commit: Commit): number =>
  commit.state.kind === 'delta' ? commit.state.depth : 0;

export type SessionStatus = {
  code: 'ok' | 'error' | 'syncing';
  lastSave?: string;
  error?: string;
}

export interface SliceStore<S, E> {
  myPubKey: AgentPubKey;

  workspace: WorkspaceStore<S, E>;

  /** Materialized plain-JS snapshot of the state, recomputed per update.
   *  Leak-free: snapshots are ordinary objects reclaimed by the GC. Not an
   *  Automerge document — passing it to Automerge APIs fails. */
  state: Readable<S>;
  /** Zero-copy view of the live Automerge document, for consumers that
   *  need automerge object identity (e.g. cursor element ids). READ-ONLY:
   *  never pass it to Automerge.change or any consuming API — mutating it
   *  advances the live handle out from under the store and wedges the
   *  session. Use change() for all edits. */
  docState: Readable<Automerge.Doc<S>>;
  ephemeral: Readable<E>;

  sessionStatus: Readable<SessionStatus>;

  change(updateFn: (state: S, ephemeral: E) => void): void;
}

export function extractSlice<S1, E1, S2, E2>(
  sliceStore: SliceStore<S1, E1>,
  sliceState: (state: S1) => S2,
  sliceEphemeral: (ephemeralState: E1) => E2
): SliceStore<S2, E2> {
  return {
    myPubKey: sliceStore.myPubKey,
    workspace: sliceStore.workspace as any as WorkspaceStore<S2, E2>,
    state: derived(sliceStore.state, sliceState),
    docState: derived(
      sliceStore.docState,
      s => sliceState(s as unknown as S1) as unknown as Automerge.Doc<S2>
    ),
    ephemeral: derived(sliceStore.ephemeral, sliceEphemeral),
    sessionStatus: sliceStore.sessionStatus,
    change: updateFn =>
      sliceStore.change((state1, eph1) => {
        const state2 = sliceState(state1);
        const eph2 = sliceEphemeral(eph1);

        updateFn(state2, eph2);
      }),
  };
}

export interface SessionParticipant {
  /** Last evidence of any kind (direct signal or session link in the DHT)
   *  that the agent is in the session */
  lastSeen: number | undefined;
  /** Last direct signal received from the agent. DHT links prove membership
   *  but not liveness; only signals keep an agent in the leadership order
   *  (see SynConfig.ghostSignalTimeout). */
  lastSignalSeen?: number;
  /** When we first learned about this agent */
  firstSeen?: number;
  lastActive: number | undefined;
  syncStates: { state: Automerge.SyncState; ephemeral: Automerge.SyncState };
}

export class SessionStore<S, E> implements SliceStore<S, E> {
  get workspace() {
    return this.workspaceStore;
  }

  _participants: Writable<AgentPubKeyMap<SessionParticipant>>;
  // Memoized like state/docState/ephemeral: leadership checks read this on
  // every edit and every heartbeat tick, and each access previously built
  // a fresh derived store. The transform is read-only — the local agent is
  // seeded in the constructor.
  private _participantsDerived:
    | Readable<{ active: AgentPubKey[]; idle: AgentPubKey[]; offline: AgentPubKey[] }>
    | undefined;
  get participants() {
    if (this._participantsDerived) return this._participantsDerived;
    this._participantsDerived = derived(this._participants, i => {
      // Active is here and active recently
      const isActive = (lastActive: number | undefined) =>
        lastActive && Date.now() - lastActive < this.config.inactiveSessionThreshold;
      // Offline is not seen or active since timeout 
      const isOffline = (lastSeen: number | undefined, lastActive: number | undefined) =>
        !isActive(lastActive) && 
        (!lastSeen || Date.now() - lastSeen > this.config.outOfSessionTimeout);
      // Idle is here and seen recently but not active
      const isIdle = (lastSeen: number | undefined, lastActive: number | undefined) =>
        !isActive(lastActive) && !isOffline(lastSeen, lastActive);

      const entries = Array.from(i.entries()) as [AgentPubKey, SessionParticipant][];

      const active = entries
        .filter(
          ([_, info]) => isActive(info.lastActive))
        .map(([pubkey, _]) => pubkey);

      const idle = entries
        .filter(([_, info]) => isIdle(info.lastSeen, info.lastActive))
        .map(([pubkey, _]) => pubkey);

      // If I'm not in active or idle, add me to idle
      if (!active.find(p => isEqual(p, this.myPubKey)) 
        && !idle.find(p => isEqual(p, this.myPubKey))
      ) {
        idle.push(this.myPubKey);
      }

      const offline = entries
        .filter(([pubkey, info]) => isOffline(info.lastSeen, info.lastActive) && 
            !isEqual(pubkey, this.myPubKey))
        .map(([pubkey, _]) => pubkey);

      return {
        active,
        idle,
        offline,
      };
    });
    return this._participantsDerived;
  }

  _state: Writable<Automerge.Doc<S>>;
  // Materialized snapshot: Automerge.toJS builds a plain JS object tree
  // that the normal GC reclaims. The previous Automerge.clone here leaked
  // one un-freeable wasm doc (~doc size) per update per subscriber and per
  // transient get() — ownership passed to consumers, so syn could never
  // free them — killing long UI sessions at the wasm memory cap. See
  // docs/automerge-memory.md.
  // Memoized: the toJS walk is O(doc size), so all consumers share one
  // derived store — one walk per update regardless of subscriber count —
  // instead of each `.state` access minting its own.
  private _stateSnapshot: Readable<S> | undefined;
  get state(): Readable<S> {
    if (!this._stateSnapshot) {
      this._stateSnapshot = derived(this._state, i => Automerge.toJS(i) as S);
    }
    return this._stateSnapshot;
  }

  // Zero-copy live document for consumers needing automerge object
  // identity (cursor element ids). Read-only by contract: see SliceStore.
  private _docState: Readable<Automerge.Doc<S>> | undefined;
  get docState(): Readable<Automerge.Doc<S>> {
    if (!this._docState) {
      this._docState = derived(this._state, i => i);
    }
    return this._docState;
  }

  _ephemeral: Writable<Automerge.Doc<E>>;
  // Memoized for the same reason as `state`: one materialization per update
  private _ephemeralSnapshot: Readable<E> | undefined;
  get ephemeral(): Readable<E> {
    if (!this._ephemeralSnapshot) {
      this._ephemeralSnapshot = derived(this._ephemeral, i =>
        JSON.parse(JSON.stringify(i))
      );
    }
    return this._ephemeralSnapshot;
  }

  _currentTip: Writable<EntryRecord<Commit> | undefined>;
  get currentTip() {
    return derived(this._currentTip, i => i);
  }

  _sessionStatus: Writable<SessionStatus> = writable({ code: 'ok' });
  get sessionStatus() {
    return derived(this._sessionStatus, i => i);
  }

  private unsubscribe: () => void = () => { };
  private intervals: any[] = [];
  private deltaCount = 0;

  // Heads and delta-depth of the state recorded in the current tip commit.
  // The heads are the basis for delta commits (saveSince) and for the cheap
  // in-sync check; the depth bounds the delta chain before a snapshot is due.
  private _tipHeads: Automerge.Heads | undefined;
  private _tipDepth = 0;

  // Leadership rank is only acted on when the participant view has been
  // stable for the settling window and we're outside the collision backoff
  private _viewKey = '';
  private _viewStableSince = Date.now();
  private readonly _joinedAt = Date.now();
  private _backoffUntil = 0;

  // When our local document first diverged from the committed tip;
  // undefined while in sync. Non-leaders take over committing when this age
  // exceeds commitStaggerWindow * rank.
  private _divergedSince: number | undefined;

  // Remote changes whose dependencies haven't arrived yet. ChangeNotice
  // signals are unordered and lossy, so a change can precede the changes it
  // depends on; buffering it here instead of feeding it to applyChanges
  // keeps the live doc free of internally parked changes — the
  // precondition for the ChangeCollector MissingOps panic (automerge#1327)
  // that would otherwise poison the doc's wasm handle for the rest of the
  // session. Drained whenever new changes, sync responses, or commits land.
  private _pendingRemoteChanges: Array<{
    bytes: Uint8Array;
    receivedAt: number;
  }> = [];

  // Set by leaveSession before the live docs are freed; guards async work
  // (queued commits, late commit-resolution callbacks) from calling into
  // freed wasm handles
  private _left = false;

  // Agents we've seen leave, keyed by base64 pubkey: the discovery poll
  // ignores their lingering session links until the link delete propagates
  private _recentlyLeft: Map<string, number> = new Map();

  // Windows of the same agent on this workspace (see
  // window-coordination.ts). The owner speaks the peer protocol; followers
  // edit, broadcast their changes and keep up with the owner locally.
  private _role: 'owner' | 'follower' = 'owner';
  private readonly _windowId =
    Math.random().toString(36).slice(2) + Date.now().toString(36);
  private _channel: WindowChannelLike | undefined;
  private _localWindows = new Map<
    string,
    { lastSeen: number; syncStates: SyncStates }
  >();
  private _releaseLock: (() => Promise<void>) | undefined;
  private _windows: WindowSetup | undefined;
  private _lockWait: AbortController | undefined;
  private _syncLimiters = new Map<string, CoalescingLimiter>();
  // Commits this follower asked the owner for, by request id
  private _ownerCommits = new Map<
    string,
    { meta: unknown; resolve: () => void; reject: (error: Error) => void }
  >();
  // Commit requests of followers whose changes this owner does not have yet
  private _waitingCommitRequests: Array<{
    from: string;
    id: string;
    heads: Automerge.Heads;
    meta: unknown;
  }> = [];
  // Changes made in the current tick, sent together in one ChangeNotice
  private _outgoing:
    | { state: Uint8Array[]; ephemeral: Uint8Array[] }
    | undefined;

  /** Whether this window speaks the peer protocol for the agent. False in
   *  a window that joined while another window of the same agent already
   *  had the workspace open. */
  get isOwner(): boolean {
    return this._role === 'owner';
  }

  get myPubKey() {
    return this.synClient.client.myPubKey;
  }

  get synClient() {
    return this.workspaceStore.documentStore.synStore.client;
  }

  private constructor(
    protected workspaceStore: WorkspaceStore<S, E>,
    protected onLeave: () => void,
    protected config: SynConfig,
    currentState: Automerge.Doc<S>,
    currentTip: EntryRecord<Commit> | undefined,
    sessionStatus: SessionStatus = { code: 'ok', lastSave: currentTip ? new Date(currentTip.action.header.timestamp).toISOString() : '' },
    initialParticipants: Array<AgentPubKey>,
    windows: WindowSetup
  ) {
    this._sessionStatus.set(sessionStatus);
    if (config.newPeersDiscoveryInterval >= config.outOfSessionTimeout) {
      console.warn(
        'SynConfig: newPeersDiscoveryInterval should be smaller than outOfSessionTimeout; participants may flap offline between discovery polls whenever signals fail'
      );
    }
    const workspaceHash = this.workspaceStore.workspaceHash;
    this.unsubscribe = this.synClient.onSignal(async synSignal => {
      if (synSignal.type !== 'SessionMessage') return;
      if (isEqual(synSignal.provenance, this.myPubKey)) return;

      const message: SessionMessage = synSignal.message;
      if (
        message &&
        isEqual(message.workspace_hash, workspaceStore.workspaceHash)
      ) {
        if (message.payload.type === 'LeaveSession') {
          this.handleLeaveSessionNotice(synSignal.provenance);
          return;
        }

        if (
          message.payload.type === 'JoinSession' ||
          !get(this._participants).get(synSignal.provenance)
        ) {
          this.handleNewParticipant(synSignal.provenance);
        } else {
          this._participants.update(p => {
            const participantInfo = p.get(synSignal.provenance);
            if (participantInfo) {
              participantInfo.lastSeen = Date.now();
              participantInfo.lastSignalSeen = Date.now();
              p.set(synSignal.provenance, participantInfo);
            }
            return p;
          });
        }

        if (message.payload.type === 'NewCommit') {
          this.handleNewCommit(message.payload.new_commit);
          return;
        }

        if (message.payload.type === 'ChangeNotice') {
          this.handleChangeNotice(
            synSignal.provenance,
            message.payload.state_changes.map(
              c => decode(c) as Uint8Array
            ),
            message.payload.ephemeral_changes.map(
              c => decode(c) as Uint8Array
            )
          );
        }
        if (message.payload.type === 'SyncReq') {
          this.handleSyncRequest(
            synSignal.provenance,
            message.payload.sync_message
              ? (decode(
                message.payload.sync_message
              ) as Uint8Array)
              : undefined,
            message.payload.ephemeral_sync_message
              ? (decode(
                message.payload.ephemeral_sync_message
              ) as Uint8Array)
              : undefined
          );
        }

        if (message.payload.type === 'Heartbeat') {
          this.handleHeartbeat(
            synSignal.provenance,
            message.payload.known_participants
          );
        }
      }
    });

    const discoveryNewParticipants = setInterval(async () => {
      const participants = await this.synClient.getWorkspaceSessionParticipants(
        workspaceHash
      );

      // Forget departures old enough for the link delete to have propagated.
      // outOfSessionTimeout is a heuristic TTL: if gossip is slower than
      // that, the agent gets re-added as idle until the delete arrives and
      // its lastSeen ages out — bounded, and its rank is protected by the
      // ghostSignalTimeout filter.
      for (const [agentB64, leftAt] of this._recentlyLeft) {
        if (Date.now() - leftAt > config.outOfSessionTimeout) {
          this._recentlyLeft.delete(agentB64);
        }
      }

      this._participants.update(p => {
        for (const link of participants) {
          const agent = retype(link.target, HashType.AGENT);
          if (isEqual(this.myPubKey, agent)) continue;

          const existing = p.get(agent);
          if (existing) {
            // The agent's session link is still in the DHT: count that as
            // presence so that leader election keeps working even when
            // remote signals (heartbeats) aren't getting through
            existing.lastSeen = Date.now();
            p.set(agent, existing);
          } else if (!this._recentlyLeft.has(encodeHashToBase64(agent))) {
            // Skip agents we've just seen leave: their link delete may not
            // have propagated to us yet, and re-adding them would put a
            // gone agent back into the leadership order
            p.set(agent, {
              lastSeen: Date.now(),
              firstSeen: Date.now(),
              lastActive: undefined,
              syncStates: {
                state: Automerge.initSyncState(),
                ephemeral: Automerge.initSyncState(),
              },
            });
            this.requestSync(agent);
          }
        }
        return p;
      });
    }, config.newPeersDiscoveryInterval);
    this.intervals.push(discoveryNewParticipants);

    const heartbeatInterval = setInterval(async () => {
      this.trackViewStability();
      this._participants.update(p => {
        const onlineParticipants = (Array.from(p.entries()) as [AgentPubKey, SessionParticipant][])
          .filter(
            ([_participant, info]) =>
              info.lastSeen &&
              Date.now() - info.lastSeen < config.outOfSessionTimeout
          )
          .map(([p, _]) => p)
          .filter(p => encodeHashToBase64(p) !== encodeHashToBase64(this.myPubKey));

        if (this._role === 'owner' && onlineParticipants.length > 0) {
          this.synClient.sendMessage(onlineParticipants, {
            workspace_hash: workspaceHash,
            payload: {
              type: 'Heartbeat',
              known_participants: onlineParticipants,
            },
          });
        }
        return p;
      });
    }, config.heartbeatInterval);
    this.intervals.push(heartbeatInterval);

    const commitInterval = setInterval(async () => {
      // The leader (rank 0) commits whenever there are changes. Other
      // participants only step in when local changes have gone uncommitted
      // past their rank's stagger window, so that a single agent takes over
      // instead of every participant committing on the same tick.
      // Ranks computed from a churning participant view (partitions,
      // rejoins) disagree across agents, so leadership is only exercised
      // once the view has been stable for the settling window, and outside
      // the collision backoff window.
      this.trackViewStability();
      if (
        this._role !== 'owner' ||
        !this.viewIsStable() ||
        Date.now() < this._backoffUntil
      ) {
        await this.updateSyncStatus();
        return;
      }
      const rank = this.leadershipRank();
      const staleFallback =
        this._divergedSince !== undefined &&
        Date.now() - this._divergedSince >
          this.config.commitStaggerWindow * rank;
      if (rank === 0 || staleFallback) {
        this._commitChanges();
      } else {
        await this.updateSyncStatus();
      }
    }, this.config.commitStrategy.CommitEveryNMs);
    this.intervals.push(commitInterval);

    this._state = writable(currentState);
    this._currentTip = writable(currentTip);
    // At join, the session state is exactly the resolved tip state
    this._tipHeads = currentTip ? Automerge.getHeads(currentState) : undefined;
    this._tipDepth = currentTip ? commitDepth(currentTip.entry) : 0;

    const participantsMap: AgentPubKeyMap<SessionParticipant> =
      new AgentPubKeyMap();

    for (const p of initialParticipants) {
      participantsMap.set(p, {
        lastSeen: Date.now(),
        firstSeen: Date.now(),
        lastActive: this.myPubKey === p ? Date.now() : undefined,
        syncStates: {
          state: Automerge.initSyncState(),
          ephemeral: Automerge.initSyncState(),
        },
      });
    }
    // Seed the local agent here, not in the participants derived transform:
    // the DHT participant list may not include us yet, and a transform that
    // mutates the writable's own value desynchronizes the map from what
    // subscribers were notified with
    if (!participantsMap.has(this.myPubKey)) {
      participantsMap.set(this.myPubKey, {
        lastSeen: Date.now(),
        firstSeen: Date.now(),
        lastActive: Date.now(),
        syncStates: {
          state: Automerge.initSyncState(),
          ephemeral: Automerge.initSyncState(),
        },
      });
    }

    this._participants = writable(participantsMap);

    let eph = Automerge.init() as Automerge.Doc<E>;

    this._ephemeral = writable(eph);

    this.setupWindows(windows);

    for (const p of initialParticipants) {
      this.requestSync(p);
    }
  }

  static async joinSession<S, E>(
    workspaceStore: WorkspaceStore<S, E>,
    onLeave: () => void,
    config: SynConfig
  ): Promise<SessionStore<S, E>> {
    const synClient = workspaceStore.documentStore.synStore.client;
    const coordination =
      config.windowCoordination === false
        ? undefined
        : config.windowCoordination ?? defaultWindowCoordination();
    const windows: WindowSetup = {
      coordination,
      name: `syn-session:${encodeHashToBase64(
        workspaceStore.workspaceHash
      )}:${encodeHashToBase64(synClient.client.myPubKey)}`,
      release: undefined,
    };
    if (coordination) {
      windows.release = await tryAcquireLock(coordination.locks, windows.name);
    }

    // Idempotent: a follower window finds the agent's session link in place
    let participants: AgentPubKey[];
    let currentTip: EntryRecord<Commit> | undefined;
    let currentState: Automerge.Doc<S>;
    try {
    participants = await synClient.joinWorkspaceSession(
      workspaceStore.workspaceHash
    );

    currentTip = await toPromise(workspaceStore.tip);
    // The session's live document must be a real Automerge doc; resolve it
    // directly (latestSnapshot serves materialized plain snapshots). The
    // session takes ownership: it is freed in leaveSession.
    if (currentTip) {
      currentState = (await workspaceStore.documentStore.resolveCommitState(
        currentTip
      )) as Automerge.Doc<S>;
    } else {
      const documentRecord = await toPromise(
        workspaceStore.documentStore.record
      );
      currentState = stateFromDocument(
        documentRecord.entry
      ) as Automerge.Doc<S>;
    }
    } catch (error) {
      // A lock kept after a failed join would leave the agent without an
      // owner window: every later join would wait for it
      await windows.release?.();
      throw error;
    }
    const sessionStatus: SessionStatus = { code: 'ok', lastSave: currentTip ? new Date(currentTip.action.header.timestamp).toISOString() : '' };

    return new SessionStore(
      workspaceStore,
      onLeave,
      config,
      currentState,
      currentTip,
      sessionStatus,
      participants,
      windows
    );
  }

  // Records when the composition of the session (active + idle participants)
  // last changed. Ranks computed from a view that is still settling are not
  // acted on: during partitions and rejoins each agent sees a different,
  // churning participant list and several agents can briefly compute rank 0.
  private trackViewStability() {
    const { active, idle } = get(this.participants);
    const viewKey = [...active, ...idle]
      .map(p => encodeHashToBase64(p))
      .sort()
      .join(',');
    if (viewKey !== this._viewKey) {
      this._viewKey = viewKey;
      this._viewStableSince = Date.now();
    }
  }

  private viewIsStable(): boolean {
    const now = Date.now();
    return (
      now - this._joinedAt >= this.config.viewSettlingWindow &&
      now - this._viewStableSince >= this.config.viewSettlingWindow
    );
  }

  // Whether all the given heads are already part of doc's history, i.e. the
  // doc already contains the changes they describe. Note that
  // Automerge.view() does NOT throw on unknown heads (it silently returns
  // the state at whatever subset exists), so missing-deps is the only
  // reliable containment check.
  private headsInHistory(
    doc: Automerge.Doc<S>,
    heads: Automerge.Heads
  ): boolean {
    return Automerge.getMissingDeps(doc, heads).length === 0;
  }

  // Whether our local document matches the state recorded in the current
  // tip commit. Heads equality is exact and cheap; when heads differ but the
  // tip's heads are part of our history, fall back to comparing content at
  // those heads (histories may differ while content is equal).
  private inSyncWithTip(): boolean {
    if (!this._tipHeads) return false;
    const state = get(this._state);
    const heads = Automerge.getHeads(state);
    if (isEqual([...heads].sort(), [...this._tipHeads].sort())) return true;
    // The tip's heads must be part of our history before view() can give a
    // meaningful answer (view does not throw on unknown heads)
    if (!this.headsInHistory(state, this._tipHeads)) return false;
    const tipView = Automerge.view(state, this._tipHeads);
    return isEqual(Automerge.toJS(tipView), Automerge.toJS(state));
  }

  private async updateSyncStatus() {
    const tip = get(this._currentTip);
    const lastSave = tip
      ? new Date(tip.action.header.timestamp).toISOString()
      : get(this.sessionStatus).lastSave;
    let inSync: boolean;
    if (this._tipHeads) {
      inSync = this.inSyncWithTip();
    } else {
      // Nothing committed yet: in sync only if we match the initial
      // snapshot. latestSnapshot serves materialized plain values, so
      // compare content against a materialization of the live doc.
      const latestSnapshot = await toPromise(
        this.workspaceStore.latestSnapshot
      );
      inSync = isEqual(latestSnapshot, Automerge.toJS(get(this._state)));
    }
    if (inSync) {
      this._divergedSince = undefined;
    }
    this._sessionStatus.set({ code: inSync ? 'ok' : 'syncing', lastSave });
  }

  /** Rank of this agent in the leadership order: 0 means leader */
  leadershipRank(): number {
    const { active, idle } = get(this.participants);
    const participants = get(this._participants);
    const now = Date.now();
    // Session links in the DHT keep an agent in the participant list, but
    // only direct signals prove it is actually running: an agent that
    // crashed without leaving would otherwise hold its rank forever
    const liveForLeadership = (p: AgentPubKey) => {
      if (isEqual(p, this.myPubKey)) return true;
      const info = participants.get(p);
      if (!info) return false;
      const freshness = info.lastSignalSeen ?? info.firstSeen ?? 0;
      return now - freshness < this.config.ghostSignalTimeout;
    };
    const sortedParticipants = [...active, ...idle]
      .filter(liveForLeadership)
      .map(p => encodeHashToBase64(p))
      .sort();
    // The participants store guarantees we are in active or idle and the
    // filter always keeps us, so indexOf can't be -1; clamp anyway so a
    // future regression degrades to "I am the leader" instead of a
    // negative stagger window that fires every tick
    return Math.max(
      0,
      sortedParticipants.indexOf(encodeHashToBase64(this.myPubKey))
    );
  }

  amILeader(): boolean {
    return this.leadershipRank() === 0;
  }

  change(updateFn: (state: S, ephemeral: E) => void) {
    const state = get(this._state);
    const ephemeralState = get(this._ephemeral);

    // The transaction runs in place on the live handle: automerge wasm
    // documents are never reclaimed by the JS GC, so a clone per keystroke
    // leaks its full doc size permanently and kills the module at the wasm
    // memory cap. Panic safety comes from the no-parked-changes invariant
    // (the panic precondition never forms) plus the catch below — a plain
    // throw from the grammar's updateFn rolls back cleanly and leaves the
    // live doc untouched.
    let newState: Automerge.Doc<S>;
    let newEphemeralState: Automerge.Doc<E> | undefined;
    let stateChanges: Uint8Array[];
    let ephemeralChanges: Uint8Array[];
    try {
      newState = Automerge.change(state, doc => {
        newEphemeralState = Automerge.change(ephemeralState, eph => {
          updateFn(doc as S, eph as E);
        });
      });
    } catch (error) {
      // A throwing grammar updateFn rolls back BOTH transactions (the
      // inner ephemeral one aborts with it) and the live docs are
      // untouched. But if the inner ephemeral transaction committed and
      // the OUTER commit then threw, the ephemeral handle has advanced —
      // the store must be re-pointed at the committed proxy or every
      // later ephemeral edit fails on an outdated document.
      if (newEphemeralState !== undefined) {
        this._ephemeral.set(newEphemeralState);
      }
      console.error('syn: change failed; state document unchanged:', error);
      throw error;
    }
    // The transactions committed on the live handles: the stores MUST be
    // re-pointed at the new proxies before anything else that can throw,
    // or they'd be left holding outdated proxies that fail every later
    // change with "Attempting to change an outdated document"
    this._state.set(newState);
    this._ephemeral.set(newEphemeralState!);

    try {
      stateChanges = Automerge.getChanges(state, newState);
      ephemeralChanges = Automerge.getChanges(
        ephemeralState,
        newEphemeralState!
      );
    } catch (error) {
      // ChangeCollector failure after a committed edit: the stores are
      // current but the change bytes can't be extracted for broadcast;
      // peers converge through the commit and sync machinery instead
      console.error(
        'syn: failed to extract committed changes for broadcast:',
        error
      );
      if (this._divergedSince === undefined) this._divergedSince = Date.now();
      this._sessionStatus.set({
        code: 'syncing',
        lastSave: get(this.sessionStatus).lastSave,
      });
      return;
    }

    this.deltaCount += stateChanges.length;
    if (stateChanges.length > 0 && this._divergedSince === undefined) {
      this._divergedSince = Date.now();
    }
    if (
      this.config.commitStrategy.CommitEveryNDeltas &&
      this.deltaCount > this.config.commitStrategy.CommitEveryNDeltas &&
      this._role === 'owner' &&
      this.amILeader() &&
      this.viewIsStable() &&
      Date.now() >= this._backoffUntil &&
      !this.commitInFlight()
    ) {
      this._commitChanges();
      console.log("Committing changes due to delta count.");
    } else if (stateChanges.length > 0) {
      this._sessionStatus.set({ code: 'syncing', lastSave: get(this.sessionStatus).lastSave });
    }

    // Set me to active
    this._participants.update(p => {
        const info = p.get(this.myPubKey);
        if (info) {
            p.set(this.myPubKey, {
                ...info,
                lastActive: Date.now(),
                lastSeen: Date.now(),
            });
        }
        return p;
    });

    if (stateChanges.length === 0 && ephemeralChanges.length === 0) return;

    // One editor action is often several change() calls in a row (the text,
    // then the selection): they leave together at the end of the tick
    if (!this._outgoing) {
      this._outgoing = { state: [], ephemeral: [] };
      queueMicrotask(() => this.flushChanges());
    }
    this._outgoing.state.push(...stateChanges);
    this._outgoing.ephemeral.push(...ephemeralChanges);
  }

  private flushChanges() {
    const outgoing = this._outgoing;
    this._outgoing = undefined;
    if (!outgoing || this._left) return;

    const otherParticipants = (
      Array.from(get(this._participants).keys()) as AgentPubKey[]
    ).filter(p => !isEqual(p, this.myPubKey));

    if (otherParticipants.length > 0) {
      this.synClient.sendMessage(otherParticipants, {
        workspace_hash: this.workspaceStore.workspaceHash,
        payload: {
          type: 'ChangeNotice',
          state_changes: outgoing.state.map(c => encode(c) as any),
          ephemeral_changes: outgoing.ephemeral.map(c => encode(c) as any),
        },
      });
    }
    // Peers never send an agent its own signals back: the other windows of
    // this agent hear about the change here
    this.postToWindows({
      type: 'change',
      stateChanges: outgoing.state,
      ephemeralChanges: outgoing.ephemeral,
    });
  }

  private handleChangeNotice(
    from: AgentPubKey,
    stateChanges: Uint8Array[],
    ephemeralChanges: Uint8Array[]
  ) {
    this._participants.update(p => {
        const participantInfo = p.get(from);
        if (participantInfo) {
            participantInfo.lastSeen = Date.now();
            participantInfo.lastSignalSeen = Date.now();
            participantInfo.lastActive = Date.now();
            p.set(from, participantInfo);
        }
        return p;
    });

    this.deltaCount += stateChanges.length;
    if (stateChanges.length > 0 && this._divergedSince === undefined) {
      // Remote uncommitted changes count as divergence too: if their author
      // can't reach the leader, our own takeover clock must cover them
      this._divergedSince = Date.now();
    }

    this.applyRemoteStateChanges(stateChanges, from);

    // Ephemeral state is best-effort by design: apply what's applicable,
    // drop the rest — but never let applyChanges park changes inside the
    // live doc or run against the live handle
    if (ephemeralChanges.length > 0) {
      try {
        const ephemeral = get(this._ephemeral);
        const result = applyAvailableChanges(ephemeral, ephemeralChanges);
        if (result.appliedCount > 0) {
          this._ephemeral.set(result.doc);
          if (result.rebuilt) freeDocLater(ephemeral);
        }
      } catch (error) {
        console.error('syn: failed to apply ephemeral changes:', error);
      }
    }

    if (stateChanges.length > 0) {
      this._sessionStatus.set({ code: 'syncing', lastSave: get(this.sessionStatus).lastSave });
    }
  }

  // Apply incoming remote changes together with any buffered ones, keeping
  // the invariant that the live doc never internally parks changes with
  // missing dependencies (automerge#1327): what can't be applied yet is
  // buffered in _pendingRemoteChanges and retried on the next delivery,
  // sync response, or commit. On a contained wasm failure the live doc is
  // untouched and we converge over the sync channel instead.
  private applyRemoteStateChanges(incoming: Uint8Array[], from?: AgentPubKey) {
    const now = Date.now();
    const kept = this._pendingRemoteChanges.filter(
      p => now - p.receivedAt < PENDING_REMOTE_CHANGE_TTL_MS
    );
    if (incoming.length === 0 && kept.length === 0) {
      this._pendingRemoteChanges = kept;
      return;
    }
    const receivedAt = new Map(kept.map(p => [p.bytes, p.receivedAt] as const));
    const state = get(this._state);
    try {
      const result = applyAvailableChanges(state, [
        ...kept.map(p => p.bytes),
        ...incoming,
      ]);
      if (result.appliedCount > 0) {
        this._state.set(result.doc);
        // on the rare parked-fallback rebuild the old live handle is
        // superseded; release it after the grace window
        if (result.rebuilt) freeDocLater(state);
      }
      this._pendingRemoteChanges = result.deferred
        .slice(-MAX_PENDING_REMOTE_CHANGES)
        .map(bytes => ({ bytes, receivedAt: receivedAt.get(bytes) ?? now }));
      if (result.deferred.length > 0 && from) {
        // The sender either has the missing dependencies or authored the
        // gap; an interactive sync closes it without waiting for retries
        this.requestSync(from);
      }
    } catch (error) {
      // No newer proxy exists to re-point the store at (applyChanges
      // yields one only on success); a mid-apply wasm failure may still
      // have advanced the handle, in which case later operations surface
      // it and the sync channel is the recovery path either way
      console.error(
        'syn: failed to apply remote changes; converging via sync:',
        error
      );
      // Keep the buffer pruned of expired entries even on the failure path
      this._pendingRemoteChanges = kept;
      if (from) this.requestSync(from);
    }
  }

  // Retry buffered remote changes; called after anything that may have
  // delivered their missing dependencies (sync responses, adopted commits)
  private drainPendingRemoteChanges() {
    if (this._pendingRemoteChanges.length === 0) return;
    this.applyRemoteStateChanges([]);
  }

  /**
   * Starts or continues a sync exchange. With a peer when this window owns
   * the session; with the other windows of this agent when it does not, or
   * when `participant` is this agent (the owner then closes any gap with
   * the peers). Rate limited per target.
   */
  requestSync(participant: AgentPubKey) {
    if (this._left) return;
    if (this._role !== 'owner' || isEqual(participant, this.myPubKey)) {
      this.requestWindowSync();
      return;
    }
    this.limited('agent:' + encodeHashToBase64(participant), () =>
      this.sendSync(participant)
    );
  }

  private limited(key: string, run: () => void) {
    let limiter = this._syncLimiters.get(key);
    if (!limiter) {
      const { burst, intervalMs } = this.config.syncRateLimit;
      limiter = new CoalescingLimiter(burst, intervalMs, run);
      this._syncLimiters.set(key, limiter);
    }
    limiter.request();
  }

  private sendSync(participant: AgentPubKey) {
    // A follower takes no part in the peer protocol; a limiter may fire
    // after the role or the session changed
    if (this._left || this._role !== 'owner') return;
    const participantEntry = get(this._participants).get(participant);
    if (!participantEntry) return;
    const syncStates = participantEntry.syncStates;

    // generateSyncMessage reconstructs changes by hash (the ChangeCollector
    // path that can panic, automerge#1327). It reads without mutating, the
    // no-parked-changes invariant keeps its panic precondition away, and a
    // clone here would leak permanently (wasm docs are never GC-reclaimed)
    // — so run it on the live docs and contain failures with the catch.
    let nextSyncState: Automerge.SyncState;
    let syncMessage: Uint8Array | null;
    let ephemeralNextSyncState: Automerge.SyncState;
    let ephemeralSyncMessage: Uint8Array | null;
    try {
      [nextSyncState, syncMessage] = Automerge.generateSyncMessage(
        get(this._state),
        syncStates.state
      );
      [ephemeralNextSyncState, ephemeralSyncMessage] =
        Automerge.generateSyncMessage(get(this._ephemeral), syncStates.ephemeral);
    } catch (error) {
      // Skip this round; the periodic machinery (discovery polls,
      // heartbeats, commit flow) retries syncing soon after
      console.error('syn: generateSyncMessage failed; skipping sync round:', error);
      return;
    }

    this._participants.update(p => {
      const info = p.get(participant);
      if (info) {
        p.set(participant, {
          ...info,
          syncStates: {
            state: nextSyncState,
            ephemeral: ephemeralNextSyncState,
          },
        });
      }
      return p;
    });

    if (syncMessage || ephemeralSyncMessage) {
      this.workspaceStore.documentStore.synStore.client.sendMessage(
        [participant],
        {
          workspace_hash: this.workspaceStore.workspaceHash,
          payload: {
            type: 'SyncReq',
            sync_message: syncMessage ? encode(syncMessage) : undefined,
            ephemeral_sync_message: ephemeralSyncMessage
              ? encode(ephemeralSyncMessage)
              : undefined,
          },
        }
      );
    }
  }

  private handleSyncRequest(
    from: AgentPubKey,
    syncMessage: Uint8Array | undefined,
    ephemeralSyncMessage: Uint8Array | undefined
  ) {
    // Every window of an agent receives the agent's signals, but the peer
    // keeps one sync state per agent: only the owner may answer
    if (this._role !== 'owner') return;
    const participantInfo = get(this._participants).get(from);
    if (!participantInfo) return;

    const stateAdvanced = this.receiveSync(
      participantInfo.syncStates,
      syncMessage,
      ephemeralSyncMessage
    );

    this._participants.update(p => {
      p.set(from, participantInfo);
      return p;
    });

    // A sync response may have delivered the dependencies buffered
    // ChangeNotice changes were waiting on
    if (stateAdvanced) {
      this.drainPendingRemoteChanges();
      // The other windows of this agent did not see this exchange
      this.requestWindowSync();
    }

    this.requestSync(from);
  }

  // Applies one incoming message of a sync exchange to the live documents
  // and to the exchange's sync states. Returns whether the state document
  // gained changes.
  private receiveSync(
    syncStates: SyncStates,
    syncMessage: Uint8Array | undefined,
    ephemeralSyncMessage: Uint8Array | undefined
  ): boolean {
    let stateAdvanced = false;
    if (syncMessage) {
      const state = get(this._state);
      let next: Automerge.Doc<S> | undefined;
      try {
        // In place: wasm docs are never GC-reclaimed, so a clone per sync
        // round leaks permanently. Failure containment is the catch below.
        const [nextDoc, nextSyncState, _message] =
          Automerge.receiveSyncMessage(
            state,
            syncStates.state,
            syncMessage
          );
        // Defensive: the sync protocol shouldn't deliver changes with
        // missing dependencies, but a doc that internally parks them is
        // one MissingOps panic away from being poisoned (automerge#1327).
        // stripParked is a cheap check on a clean doc. On the rare rebuild
        // the superseded handle — until a moment ago the LIVE doc's handle
        // (receiveSyncMessage ran in place) — is released only after the
        // grace window, since an async reader may still hold a proxy of it.
        next = hasParkedChanges(nextDoc) ? stripParked(nextDoc) : nextDoc;
        const changes = Automerge.getChanges(state, next);
        syncStates.state = nextSyncState;
        this._state.set(next);
        if (next !== nextDoc) freeDocLater(nextDoc);
        this.deltaCount += changes.length;
        if (changes.length > 0 && this._divergedSince === undefined) {
          this._divergedSince = Date.now();
        }
        stateAdvanced = changes.length > 0;
      } catch (error) {
        // The half-advanced sync state is untrustworthy after a failure;
        // restarting the conversation costs one extra negotiation round.
        // receiveSyncMessage ran in place, so when a newer valid proxy
        // exists the store must be re-pointed at it — otherwise the store
        // keeps an outdated proxy and every later operation throws.
        console.error(
          'syn: sync receive failed; restarting sync with peer:',
          error
        );
        if (next !== undefined) this._state.set(next);
        syncStates.state = Automerge.initSyncState();
        this._sessionStatus.set({
          code: 'syncing',
          lastSave: get(this.sessionStatus).lastSave,
        });
      }
    }

    if (ephemeralSyncMessage) {
      const ephemeral = get(this._ephemeral);
      let next: Automerge.Doc<E> | undefined;
      try {
        const [nextDoc, nextSyncState, _message] =
          Automerge.receiveSyncMessage(
            ephemeral,
            syncStates.ephemeral,
            ephemeralSyncMessage
          );
        syncStates.ephemeral = nextSyncState;
        // see the state branch above for the grace-window release
        next = hasParkedChanges(nextDoc) ? stripParked(nextDoc) : nextDoc;
        this._ephemeral.set(next);
        if (next !== nextDoc) freeDocLater(nextDoc);
      } catch (error) {
        console.error(
          'syn: ephemeral sync receive failed; restarting sync:',
          error
        );
        if (next !== undefined) this._ephemeral.set(next);
        syncStates.ephemeral = Automerge.initSyncState();
      }
    }

    return stateAdvanced;
  }

  // A commit made by a peer, or by another window of this agent
  private handleNewCommit(record: Record) {
    const currentTip = get(this._currentTip);
    const newCommit = new EntryRecord<Commit>(record);
    const author =
      record.signed_action.hashed.content.header
        .author;

    // An identical entry authored concurrently by another agent (e.g.
    // two leaders racing the same deterministic merge) carries the
    // same content: no merging or syncing needed. Keep the canonical
    // (lowest base64) action as our tip so all agents converge on it.
    if (
      currentTip &&
      encodeHashToBase64(newCommit.entryHash) ===
        encodeHashToBase64(currentTip.entryHash)
    ) {
      if (
        encodeHashToBase64(newCommit.actionHash) <
        encodeHashToBase64(currentTip.actionHash)
      ) {
        this._currentTip.set(newCommit);
      }
      return;
    }

    // Apply the commit's payload to our local document. The
    // notification carries the data itself, so we converge even when
    // its author is no longer reachable for an interactive sync.
    const payload: CommitState = newCommit.entry.state;

    let commitHeads: Automerge.Heads;
    try {
      const state = get(this._state);
      if (payload.kind === 'delta') {
        commitHeads = payload.heads;
        // Skip application when our document already contains the
        // delta's changes (the common case: they arrived through
        // ChangeNotice signals before the commit did)
        if (!this.headsInHistory(state, commitHeads)) {
          // Apply on a clone outside the store update so a mid-apply
          // throw can't freeze the live document, then rebuild
          // through save/load (automerge#1327, see mergeRebuilt)
          const actor = Automerge.getActorId(state);
          const applied = Automerge.loadIncremental(
            Automerge.clone(state, actor),
            payload.data
          );
          const next = Automerge.load(Automerge.save(applied), {
            actor,
          }) as Automerge.Doc<S>;
          // the clone+loadIncremental intermediate is superseded by
          // the round-tripped doc; wasm docs are never GC-reclaimed
          freeDoc(applied);
          if (!this.headsInHistory(next, commitHeads)) {
            // The delta references history we don't have. Don't adopt
            // the tip; converge through an interactive sync with the
            // author and through reconstruction from the locally
            // integrated DHT store as gossip delivers the chain.
            this.requestSync(author);
            this.workspaceStore.documentStore
              .resolveCommitState(newCommit)
              .then(doc => {
                if (this._left) return;
                const current = get(this._state);
                this._state.set(
                  this.mergeRebuilt(
                    Automerge.clone(
                      current,
                      Automerge.getActorId(current)
                    ),
                    doc as Automerge.Doc<S>
                  )
                );
                freeDoc(doc as Automerge.Doc<S>);
                freeDocLater(current);
                this.drainPendingRemoteChanges();
                void this.updateSyncStatus();
              })
              .catch(() => {
                // Part of the chain hasn't gossiped to us yet; the
                // sync path converges us in the meantime
              });
            void this.updateSyncStatus();
            return;
          }
          let adopted = next;
          if (hasParkedChanges(next)) {
            adopted = stripParked(next);
            freeDoc(next);
          }
          this._state.set(adopted);
          // the old live handle is superseded; release it after the
          // grace window so in-flight async readers finish first
          freeDocLater(state);
          this.drainPendingRemoteChanges();
        }
      } else {
        const commitState = Automerge.load(
          payload.data
        ) as Automerge.Doc<S>;
        commitHeads = Automerge.getHeads(commitState);
        try {
          // Skip the merge when our document already contains the
          // commit's changes
          if (!this.headsInHistory(state, commitHeads)) {
            // Merge a clone outside the store update: Automerge.merge
            // consumes its target, so a failure mid-merge must not
            // leave the live document frozen
            const next = this.mergeRebuilt(
              Automerge.clone(state, Automerge.getActorId(state)),
              commitState
            );
            this._state.set(next);
            freeDocLater(state);
            this.drainPendingRemoteChanges();
          }
        } finally {
          // Released on BOTH paths: the already-in-history skip is
          // the common case (ChangeNotice delivers the changes before
          // the commit notice), and leaking here costs one full doc
          // per snapshot commit per participant
          freeDoc(commitState);
        }
      }
    } catch (error) {
      // Don't adopt a tip whose content we couldn't absorb: our next
      // commit would silently drop that content from the history.
      // Leaving our tip alone forks the workspace instead, and the
      // merge path resolves the fork; meanwhile try to converge
      // through an interactive sync.
      console.error('Failed to merge state from incoming commit:', error);
      this.requestSync(author);
      return;
    }

    if (
      currentTip &&
      !newCommit.entry.previous_commit_hashes.find(
        previous_commit =>
          previous_commit.toString() === currentTip.actionHash.toString()
      )
    ) {
      // The commit doesn't descend from our tip: we and its author
      // were committing against different parents. Request a sync so
      // that the author also learns about our changes, and back our
      // own commits off by a jittered window so a retry doesn't
      // collide again.
      this.requestSync(author);
      this._backoffUntil =
        Date.now() +
        Math.random() *
          (this.config.commitStrategy.CommitEveryNMs ?? 10000);
    }

    this._currentTip.set(newCommit);
    this._tipHeads = commitHeads;
    this._tipDepth = payload.kind === 'delta' ? payload.depth : 0;
    // Refresh the save point and clear the divergence clock if the
    // commit covered our local changes; otherwise the clock keeps
    // running so a non-leader can still take over committing what
    // the leader is missing
    void this.updateSyncStatus();
  }

  // ---- Windows of the same agent ----

  private setupWindows(windows: WindowSetup) {
    const { coordination } = windows;
    if (!coordination) return;
    this._windows = windows;
    this._releaseLock = windows.release;
    this._role = windows.release ? 'owner' : 'follower';

    const channel = coordination.openChannel(windows.name);
    this._channel = channel;
    channel.onmessage = event => {
      try {
        this.handleWindowMessage(event.data as WindowMessage);
      } catch (error) {
        console.error(
          'syn: failed to handle a message from another window:',
          error
        );
      }
    };
    this.postToWindows({ type: 'hello' });
    this.intervals.push(
      setInterval(() => this.windowTick(), this.config.heartbeatInterval)
    );

    if (this._role === 'follower') {
      // Granted when the owner window leaves or disappears
      const wait = new AbortController();
      this._lockWait = wait;
      const held: Promise<unknown> = coordination.locks
        .request(windows.name, { signal: wait.signal }, lock => {
          if (!lock || this._left) return undefined;
          return new Promise<void>(release => {
            this._releaseLock = async () => {
              release();
              await held;
            };
            this.becomeOwner();
          });
        })
        .catch(() => {
          // aborted by leaveSession
        });
    }
  }

  // Returns the error when the message could not be posted
  private postToWindows(message: { type: WindowMessage['type']; to?: string } & { [key: string]: unknown }): unknown {
    if (!this._channel) return undefined;
    try {
      this._channel.postMessage({ ...message, from: this._windowId });
    } catch (error) {
      console.warn('syn: could not reach the other windows:', error);
      return error;
    }
    return undefined;
  }

  private windowTick() {
    if (this._left) return;
    this.postToWindows({ type: 'hello' });
    const deadline =
      Date.now() - WINDOW_TIMEOUT_HEARTBEATS * this.config.heartbeatInterval;
    for (const [id, info] of this._localWindows) {
      if (info.lastSeen < deadline) this.forgetWindow(id);
    }
    // The channel is reliable and free: a periodic exchange closes any gap
    // between the windows, whatever caused it
    this.requestWindowSync();
  }

  private forgetWindow(id: string) {
    this._localWindows.delete(id);
    this._waitingCommitRequests = this._waitingCommitRequests.filter(
      r => r.from !== id
    );
    this._syncLimiters.get('window:' + id)?.cancel();
    this._syncLimiters.delete('window:' + id);
  }

  private handleWindowMessage(message: WindowMessage) {
    if (this._left || !message || message.from === this._windowId) return;
    if (message.to !== undefined && message.to !== this._windowId) return;

    if (message.type === 'bye') {
      this.forgetWindow(message.from);
      return;
    }

    const known = this._localWindows.get(message.from);
    if (known) {
      known.lastSeen = Date.now();
    } else {
      this._localWindows.set(message.from, {
        lastSeen: Date.now(),
        syncStates: freshSyncStates(),
      });
      this.requestWindowSync(message.from);
      // It may be the owner, which holds the lock before it listens: a
      // commit-request posted in between reached nobody
      for (const [id, { meta }] of this._ownerCommits) {
        this.postCommitRequest(id, meta);
      }
    }

    switch (message.type) {
      case 'change':
        // Gaps are closed by a sync with the windows: see requestSync
        this.handleChangeNotice(
          this.myPubKey,
          message.stateChanges,
          message.ephemeralChanges
        );
        break;
      case 'sync': {
        const info = this._localWindows.get(message.from)!;
        const stateAdvanced = this.receiveSync(
          info.syncStates,
          message.syncMessage,
          message.ephemeralSyncMessage
        );
        if (stateAdvanced) this.drainPendingRemoteChanges();
        this.requestWindowSync(message.from);
        break;
      }
      case 'commit':
        this.handleNewCommit(message.record as Record);
        break;
      case 'commit-request':
        if (this._role !== 'owner') break;
        if (
          !this._waitingCommitRequests.some(
            r => r.from === message.from && r.id === message.id
          )
        ) {
          this._waitingCommitRequests.push({
            from: message.from,
            id: message.id,
            heads: message.heads,
            meta: message.meta,
          });
        }
        break;
      case 'commit-done': {
        const pending = this._ownerCommits.get(message.id);
        if (!pending) break;
        this._ownerCommits.delete(message.id);
        if (message.error !== undefined) {
          pending.reject(new Error(message.error));
        } else {
          pending.resolve();
        }
        break;
      }
      case 'owner':
        // The previous owner may have gone before answering
        for (const [id, { meta }] of this._ownerCommits) {
          this.postCommitRequest(id, meta);
        }
        break;
    }
    this.runReadyCommitRequests();
  }

  // Commits for the followers whose changes have arrived. A request can
  // overtake its changes (they travel in other messages, and some are only
  // delivered by a sync exchange): committing then would leave them out.
  private runReadyCommitRequests() {
    if (this._role !== 'owner' || this._waitingCommitRequests.length === 0) {
      return;
    }
    const state = get(this._state);
    const waiting = this._waitingCommitRequests;
    this._waitingCommitRequests = [];
    for (const request of waiting) {
      if (!this.headsInHistory(state, request.heads)) {
        this._waitingCommitRequests.push(request);
        this.requestWindowSync(request.from);
        continue;
      }
      const { from: to, id } = request;
      this.commitChanges(request.meta).then(
        () => this.postToWindows({ type: 'commit-done', to, id }),
        error =>
          this.postToWindows({
            type: 'commit-done',
            to,
            id,
            error: (error as Error)?.message ?? String(error),
          })
      );
    }
  }

  private postCommitRequest(id: string, meta: unknown): unknown {
    return this.postToWindows({
      type: 'commit-request',
      id,
      heads: Automerge.getHeads(get(this._state)),
      meta,
    });
  }

  // Two windows committing for one agent would fork the workspace: a
  // follower has the owner commit, and resolves once that commit is done
  private requestOwnerCommit(meta?: unknown): Promise<undefined> {
    if (this._left) return Promise.resolve(undefined);
    // Our latest changes must reach the owner before the request does
    this.flushChanges();
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return new Promise((resolve, reject) => {
      this._ownerCommits.set(id, {
        meta,
        resolve: () => resolve(undefined),
        reject,
      });
      // e.g. a meta that structured clone can't copy
      const error = this.postCommitRequest(id, meta);
      if (error !== undefined) {
        this._ownerCommits.delete(id);
        reject(error);
      }
    });
  }

  // Sync with one window of this agent, or with all of them
  private requestWindowSync(windowId?: string) {
    if (this._left) return;
    const ids = windowId ? [windowId] : [...this._localWindows.keys()];
    for (const id of ids) {
      this.limited('window:' + id, () => this.sendWindowSync(id));
    }
  }

  private sendWindowSync(id: string) {
    const info = this._localWindows.get(id);
    if (!info || this._left) return;
    let syncMessage: Uint8Array | null;
    let ephemeralSyncMessage: Uint8Array | null;
    try {
      [info.syncStates.state, syncMessage] = Automerge.generateSyncMessage(
        get(this._state),
        info.syncStates.state
      );
      [info.syncStates.ephemeral, ephemeralSyncMessage] =
        Automerge.generateSyncMessage(
          get(this._ephemeral),
          info.syncStates.ephemeral
        );
    } catch (error) {
      console.error('syn: generateSyncMessage failed; skipping sync round:', error);
      return;
    }
    if (syncMessage || ephemeralSyncMessage) {
      this.postToWindows({
        type: 'sync',
        to: id,
        syncMessage: syncMessage ?? undefined,
        ephemeralSyncMessage: ephemeralSyncMessage ?? undefined,
      });
    }
  }

  // The owner window left or disappeared and this window now holds the lock
  private becomeOwner() {
    if (this._left) {
      this._releaseLock?.();
      return;
    }
    this._role = 'owner';
    this._lockWait = undefined;
    this._viewStableSince = Date.now();
    this.postToWindows({ type: 'owner' });

    // Commits we asked the previous owner for and that it did not confirm
    const unanswered = [...this._ownerCommits.values()];
    this._ownerCommits.clear();
    for (const { meta, resolve, reject } of unanswered) {
      this.commitChanges(meta).then(resolve, reject);
    }

    const others: AgentPubKey[] = [];
    this._participants.update(p => {
      for (const [agent, info] of Array.from(p.entries()) as [
        AgentPubKey,
        SessionParticipant
      ][]) {
        if (isEqual(agent, this.myPubKey)) continue;
        // Never used while following
        p.set(agent, { ...info, syncStates: freshSyncStates() });
        others.push(agent);
      }
      return p;
    });

    const workspaceHash = this.workspaceStore.workspaceHash;
    this.synClient
      .joinWorkspaceSession(workspaceHash)
      .then(async () => {
        if (this._left) return;
        // The peers' sync state for this agent was built against the
        // previous owner's document. JoinSession makes them start over
        // (the zome only sends it when the session link was gone).
        if (others.length > 0) {
          await this.synClient.sendMessage(others, {
            workspace_hash: workspaceHash,
            payload: { type: 'JoinSession' },
          });
        }
        for (const agent of others) this.requestSync(agent);
      })
      .catch(error =>
        console.error('syn: failed to take over the session:', error)
      );
  }

  // Resolves once the lock, if this window held it, is free
  private closeWindows(): Promise<void> {
    this.postToWindows({ type: 'bye' });
    try {
      this._channel?.close();
    } catch (error) {
      // already closed
    }
    this._channel = undefined;
    this._lockWait?.abort();
    this._lockWait = undefined;
    for (const limiter of this._syncLimiters.values()) limiter.cancel();
    this._syncLimiters.clear();
    for (const { reject } of this._ownerCommits.values()) {
      reject(new Error('syn: left the session before the commit was done'));
    }
    this._ownerCommits.clear();
    this._localWindows.clear();
    const released = this._releaseLock?.() ?? Promise.resolve();
    this._releaseLock = undefined;
    return released;
  }

  // All commit attempts are funneled through a single promise chain: two
  // commits running concurrently would read the same tip and produce forked
  // sibling commits that then need a merge commit to resolve.
  private _commitQueue: Promise<unknown> = Promise.resolve();
  private _commitsInFlight = 0;

  private commitInFlight(): boolean {
    return this._commitsInFlight > 0;
  }

  // Public commitChanges: waits for any pending commit and issues a commit
  // afterwards.
  async commitChanges(meta?: any) {
    if (this._role !== 'owner') return this.requestOwnerCommit(meta);
    this._commitsInFlight += 1;
    const run = this._commitQueue.then(() =>
      this.commitChangesWithRetry(meta)
    );
    // The queue must survive a failed commit; callers see the failure
    // through `run`
    this._commitQueue = run
      .catch(() => {})
      .finally(() => {
        this._commitsInFlight -= 1;
      });
    return run;
  }

  // Validation fetches a commit's dependencies (parent commits, the
  // document entry) at authoring time; when a freshly adopted tip hasn't
  // been gossiped to our conductor yet the commit fails with a retryable
  // DepMissingFromDht. Recompute the commit from scratch after a short
  // wait — the tips may have moved while we waited.
  private async commitChangesWithRetry(meta?: any) {
    const MAX_RETRIES = 3;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.commitChangesInternal(meta);
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        const retryable = /may be retried|DepMissingFromDht/.test(message);
        if (!retryable || attempt >= MAX_RETRIES || this._left) {
          throw error;
        }
        console.warn(
          `Commit hit a retryable dependency error (attempt ${
            attempt + 1
          }/${MAX_RETRIES}), retrying:`,
          message
        );
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }

  // This is the version of commitChanges that is called by the periodic
  // update manager. If there is already a commit in progress the request is
  // ignored: the pending commit will pick these changes up.
  private _commitChanges(meta?: any) {
    if (this.commitInFlight()) {
      return;
    }
    this.commitChanges(meta).catch(error =>
      console.error('Commit failed in _commitChanges:', error)
    );
  }

  // Merge `other` into `doc` and rebuild the doc through an
  // actor-preserving save/load round-trip: merged documents can be left
  // with internal index gaps that later make change commits or
  // sync-message generation panic inside the wasm module
  // (https://github.com/automerge/automerge/issues/1327).
  // Both call sites pass a caller-owned clone as `doc`; the merged handle
  // is superseded by the rebuilt doc and released here (wasm docs are
  // never GC-reclaimed).
  private mergeRebuilt(
    doc: Automerge.Doc<S>,
    other: Automerge.Doc<S>
  ): Automerge.Doc<S> {
    const merged = Automerge.merge(doc, other);
    const rebuilt = rebuildConsistent(merged);
    freeDoc(merged);
    return rebuilt;
  }

  private notifyNewCommit(newCommit: EntryRecord<Commit>) {
    const otherParticipants = (
      Array.from(get(this._participants).keys()) as AgentPubKey[]
    ).filter(p => !isEqual(p, this.myPubKey));
    this.workspaceStore.documentStore.synStore.client.sendMessage(
      otherParticipants,
      {
        workspace_hash: this.workspaceStore.workspaceHash,
        payload: {
          type: 'NewCommit',
          new_commit: newCommit.record as Record,
        },
      }
    );
    this.postToWindows({ type: 'commit', record: newCommit.record });
  }

  // Record `commit` as our save point: every local change up to it has been
  // persisted to the DHT
  private markSaved(commit: EntryRecord<Commit>) {
    this.deltaCount = 0;
    this._divergedSince = undefined;
    this._sessionStatus.set({
      code: 'ok',
      lastSave: new Date(commit.action.header.timestamp).toISOString(),
    });
  }

  private async commitChangesInternal(meta?: any) {
    // A commit queued before leaveSession may run after it; the live docs
    // are freed then, so touching them would be a use-after-free
    if (this._left) return;
    const tipAtStart = get(this._currentTip);
    if (this._tipHeads && tipAtStart) {
      if (this.inSyncWithTip()) {
        // Nothing to commit; refresh the save point so the UI doesn't stay
        // on 'syncing' after content-equal edits (e.g. type then delete)
        this.markSaved(tipAtStart);
        return;
      }
    } else {
      const latestSnapshot = await toPromise(
        this.workspaceStore.latestSnapshot
      );
      if (isEqual(latestSnapshot, Automerge.toJS(get(this._state)))) {
        // Nothing to commit, just return
        this._divergedSince = undefined;
        this._sessionStatus.set({
          code: 'ok',
          lastSave: get(this.sessionStatus).lastSave,
        });
        return;
      }
    }

    if (meta) {
      meta = encode(meta);
    }

    // Check if there are multiple distinct workspace tips that need merging.
    // Tips sharing an entry hash are byte-identical commits authored
    // concurrently and don't count as divergence.
    const tipGroups = await this.workspaceStore.getCurrentTipGroups();
    let currentTip = get(this._currentTip);

    if (tipGroups.length > 1) {
      console.log('Multiple workspace tips detected during session commit, merging:', tipGroups.flat().map(h => encodeHashToBase64(h)));
      // Merge the tips before creating our commit
      const mergedCommit = await this.workspaceStore.merge(tipGroups.flat());

      // Bring the merged state into our own document; otherwise the commit
      // below would replace the merge with our pre-merge snapshot. Only
      // adopt the merge commit as our tip once its content is absorbed.
      const mergedState = stateFromCommit(
        mergedCommit.entry
      ) as Automerge.Doc<S>;
      const mergedHeads = Automerge.getHeads(mergedState);
      const state = get(this._state);
      if (!this.headsInHistory(state, mergedHeads)) {
        const next = this.mergeRebuilt(
          Automerge.clone(state, Automerge.getActorId(state)),
          mergedState
        );
        this._state.set(next);
        freeDocLater(state);
      }
      freeDoc(mergedState);

      currentTip = mergedCommit;
      this._currentTip.set(mergedCommit);
      this._tipHeads = mergedHeads;
      this._tipDepth = 0;

      // If the merge already contains everything we have locally, the merge
      // commit is the new tip and the only thing to broadcast: there is
      // nothing left to commit. Otherwise skip the intermediate broadcast —
      // the commit below supersedes the merge commit, references it as
      // parent, and carries the merged state. Trade-off: recipients whose
      // tip is a pre-merge commit won't find their tip in the follow-up's
      // previous_commit_hashes and fall back to one requestSync round trip,
      // instead of every participant paying a second full-document
      // broadcast.
      if (this.inSyncWithTip()) {
        this.notifyNewCommit(mergedCommit);
        this.markSaved(mergedCommit);
        return;
      }
    }

    // Supersede every action hash of the tip's group: concurrently authored
    // identical entries must all stop being tips
    let previous_commit_hashes: Array<ActionHash> = [];
    if (currentTip) {
      const tipB64 = encodeHashToBase64(currentTip.actionHash);
      const group = tipGroups.find(g =>
        g.some(h => encodeHashToBase64(h) === tipB64)
      );
      previous_commit_hashes = group ?? [currentTip.actionHash];
    }

    const stateAtCommit = get(this._state);
    const stateHeads = Automerge.getHeads(stateAtCommit);

    // Store only the changes since the tip; write a full snapshot for the
    // first commit, when the delta chain has reached the snapshot cadence,
    // or when the tip's heads aren't fully part of our history
    const snapshotEvery = this.config.commitStrategy.SnapshotEveryNCommits;
    const canDelta =
      !!currentTip &&
      !!this._tipHeads &&
      this._tipDepth + 1 < snapshotEvery &&
      this.headsInHistory(stateAtCommit, this._tipHeads);

    let payload: CommitState | undefined;
    let newDepth = 0;
    if (canDelta) {
      // saveSince can panic (MissingOps) when the live doc carries
      // out-of-order/pending changes from rapid ChangeNotice traffic — a
      // state Automerge.save() tolerates but the incremental encoder does
      // not. Compute the delta on a clone so a panic poisons only the
      // throwaway doc and never the live session document, and fall back to
      // a full snapshot when it can't produce a clean delta.
      let clone: Automerge.Doc<S> | undefined;
      try {
        clone = Automerge.clone(
          stateAtCommit,
          Automerge.getActorId(stateAtCommit)
        );
        const data = Automerge.saveSince(clone, this._tipHeads!);
        newDepth = this._tipDepth + 1;
        payload = {
          kind: 'delta',
          data,
          heads: stateHeads,
          depth: newDepth,
        };
      } catch (error) {
        console.warn(
          'saveSince failed; falling back to a snapshot commit:',
          error
        );
        newDepth = 0;
      } finally {
        // one full-doc clone per delta commit would otherwise leak
        // permanently (wasm docs are never GC-reclaimed)
        if (clone !== undefined) freeDoc(clone);
      }
    }
    if (!payload) {
      payload = { kind: 'snapshot', data: Automerge.save(stateAtCommit) };
    }

    const commit: Commit = {
      authors: [
        ...(Array.from(get(this._participants).keys()) as AgentPubKey[]),
        this.synClient.client.myPubKey,
      ],
      meta,
      previous_commit_hashes,
      state: payload,
      document_hash: this.workspaceStore.documentStore.documentHash,
    };

    try {
      const newCommit = await this.synClient.createCommit(commit);

      this._currentTip.set(newCommit);
      this._tipHeads = stateHeads;
      this._tipDepth = newDepth;
      this.notifyNewCommit(newCommit);

      await this.synClient.updateWorkspaceTip(
        this.workspaceStore.workspaceHash,
        newCommit.actionHash,
        previous_commit_hashes
      );

      this.markSaved(newCommit);
    } catch (error) {
      console.error('Error committing changes:', error);
      this._sessionStatus.set({ code: 'error', error: (error as Error)?.message, lastSave: get(this.sessionStatus).lastSave });
      throw error;
    }
  }

  private handleHeartbeat(_from: AgentPubKey, participants: AgentPubKey[]) {
    this._participants.update(p => {
      const newParticipants = participants.filter(
        maybeNew => !p.has(maybeNew) && !isEqual(maybeNew, this.myPubKey)
      );

      for (const newParticipant of newParticipants) {
        p.set(newParticipant, {
          lastSeen: undefined,
          firstSeen: Date.now(),
          lastActive: undefined,
          syncStates: {
            state: Automerge.initSyncState(),
            ephemeral: Automerge.initSyncState(),
          },
        });

        this.requestSync(newParticipant);
      }

      return p;
    });
  }

  async leaveSession(): Promise<void> {
    const participants = get(this.participants).active;

    if (this._role === 'owner' && participants.length === 1) {
      await this.commitChanges();
      console.log('Committed changes before leaving session');
    }
    this.flushChanges();

    this.unsubscribe();
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    // No new commits start after this point, and any in-flight commit must
    // finish before the live docs are freed — a queued commit resuming
    // after the free would call into a freed wasm handle ("null pointer
    // passed to rust"). The drain is bounded: a commit stuck on the DHT
    // (e.g. resolving a commit chain that hasn't gossiped over) must not
    // hang leaveSession forever, and on timeout the frees are skipped —
    // a bounded leak beats a use-after-free.
    this._left = true;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      this._commitQueue.catch(() => {}).then(() => true),
      new Promise<false>(resolve => {
        drainTimer = setTimeout(
          () => resolve(false),
          LEAVE_COMMIT_DRAIN_TIMEOUT_MS
        );
      }),
    ]);
    clearTimeout(drainTimer);
    // After the drain: the other windows must hear about a commit that was
    // in flight, or the next owner would commit on the older tip
    const windows = this._windows;
    await this.closeWindows();
    let leaveError: unknown;
    try {
      if (windows?.coordination) {
        // The lock is free only when no other window of this agent holds
        // it or waits for it. Otherwise one of them owns the session now:
        // for the peers the agent never left.
        const release = await tryAcquireLock(
          windows.coordination.locks,
          windows.name
        );
        if (release) {
          try {
            await this.synClient.leaveWorkspaceSession(
              this.workspaceStore.workspaceHash
            );
          } finally {
            await release();
          }
        }
      } else {
        await this.synClient.leaveWorkspaceSession(
          this.workspaceStore.workspaceHash
        );
      }
    } catch (error) {
      // Rethrown below, after the session's resources are released
      leaveError = error;
    }
    if (drained) {
      // The session is finished: release its live documents (wasm docs are
      // never GC-reclaimed, so join/leave cycles would otherwise accumulate
      // a doc per session). Using this store after leaveSession is invalid.
      freeDoc(get(this._state));
      freeDoc(get(this._ephemeral));
    } else {
      console.warn(
        'syn: leaveSession: a commit was still in flight after ' +
          LEAVE_COMMIT_DRAIN_TIMEOUT_MS +
          'ms; deferring the session document release until it settles'
      );
      // _left guarantees no new commits enter the queue, so whenever the
      // stuck commit finally settles nothing else can touch the docs:
      // the leak becomes a deferred cleanup instead of a permanent one
      this._commitQueue.catch(() => {}).then(() => {
        freeDoc(get(this._state));
        freeDoc(get(this._ephemeral));
      });
    }
    this._pendingRemoteChanges = [];
    this.onLeave();
    if (leaveError !== undefined) throw leaveError;
  }

  private handleNewParticipant(participant: AgentPubKey) {
    // A direct signal from the agent: if we recently saw it leave, it has
    // rejoined
    this._recentlyLeft.delete(encodeHashToBase64(participant));
    this._participants.update(p => {
      p.set(participant, {
        lastSeen: Date.now(),
        lastSignalSeen: Date.now(),
        firstSeen: Date.now(),
        lastActive: undefined,
        syncStates: {
          state: Automerge.initSyncState(),
          ephemeral: Automerge.initSyncState(),
        },
      });
      return p;
    });
    this.requestSync(participant);
  }

  private handleLeaveSessionNotice(participant: AgentPubKey) {
    // Remember the departure: the discovery poll may keep seeing the
    // agent's session link until the link delete propagates to us, and
    // must not re-add them
    this._recentlyLeft.set(encodeHashToBase64(participant), Date.now());
    const limiterKey = 'agent:' + encodeHashToBase64(participant);
    this._syncLimiters.get(limiterKey)?.cancel();
    this._syncLimiters.delete(limiterKey);
    this._participants.update(p => {
      p.delete(participant);
      return p;
    });
  }
}
