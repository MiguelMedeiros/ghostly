import type { EngineClientSink } from "@ghostly/browser/engine/server";
import type { AttentionEvent, RpcRequest } from "@ghostly/browser/shared/rpc";
import { databaseName } from "@ghostly/browser/shared/idb";
import type { StoredMessage, StoredService } from "@ghostly/browser/shared/types";
import { mayReach } from "@ghostly/browser/engine/serviceAccess";

/**
 * Stands in for `@ghostly/browser/engine/server` in the offscreen document: the
 * peer itself is tested in packages/browser; here only what the extension does
 * with it matters. The control object lives on `globalThis` so the test and a
 * module re-imported after `vi.resetModules()` share it.
 */

export interface EngineResponse {
  status: number;
  headers: [string, string][];
  bytes(): Promise<Uint8Array>;
}

export interface EngineRequestInit {
  method: string;
  path: string;
  headers: [string, string][];
  body: Uint8Array | null;
  maxResponseBytes: number;
}

export interface FakeEngineControl {
  servers: FakeEngineServer[];
  /** Peers starting and stopping, in order: `start <database>`, `stop <database>`. */
  log: string[];
  ready: Promise<void>;
  /**
   * When the next peer's chats are restored (`GhostlyNode.restored`), what the document answers the worker's ping on:
   * `ready` when unset, as a start whose links take no time.
   */
  restored?: Promise<void>;
  respond: (peer: string, service: string, init: EngineRequestInit) => Promise<EngineResponse>;
  /** The chats the peer's state lists (`getState().links`): what a contact shares, by name. */
  links?: { id?: string; peerPubKeyZ32: string; peerServices: { id: string; name: string }[] | null; lastMessageAt?: number }[];
  /** The apps this peer shares (`getState().services`), which `setServiceEnabled` turns on and off as the engine's does. */
  services?: StoredService[];
  /** Per chat or group, the whole history `history` sends the client that asks for it; none sends nothing. */
  history?: Record<string, StoredMessage[]>;
  /** What the peer answers a page's call, as `EngineServer.handle` posts it; undefined: no answer. */
  answer?: (method: string, params: unknown) => Promise<unknown> | undefined;
  /** Runs as a peer stops, before its stop is over: what the peer and its pages still do while it ends. */
  onShutdown?: () => Promise<void>;
  /** The peer's own settings (`getSettings()`, `getState().settings`): what it holds now, whatever a page believes. */
  settings?: { relayOnly?: boolean };
}

export function engineControl(): FakeEngineControl {
  const holder = globalThis as { __fakeEngine?: FakeEngineControl };
  holder.__fakeEngine ??= { servers: [], log: [], ready: Promise.resolve(), respond: async () => okResponse("") };
  return holder.__fakeEngine;
}

export function resetEngine(): FakeEngineControl {
  delete (globalThis as { __fakeEngine?: FakeEngineControl }).__fakeEngine;
  return engineControl();
}

export function okResponse(body: string, status = 200, headers: [string, string][] = []): EngineResponse {
  return { status, headers, bytes: async () => new TextEncoder().encode(body) };
}

export class FakeEngineServer {
  readonly attached: EngineClientSink[] = [];
  /** What each attach asked for besides the client (`read`, `scope`), in order. */
  readonly attachedWith: unknown[][] = [];
  readonly detached: EngineClientSink[] = [];
  readonly handled: { client: EngineClientSink; request: RpcRequest }[] = [];
  /** The whole histories asked for (`history`), by whom. */
  readonly histories: { client: EngineClientSink; linkId: unknown }[] = [];
  readonly requests: { peer: string; service: string; init: EngineRequestInit }[] = [];
  shutdowns = 0;
  /** Set by the host: what `attention` hands on while no page is attached (`EngineServer.unheardAttention`). */
  unheardAttention?: (event: AttentionEvent) => void;
  /** Set by the host: a contact's call ringing with no page attached, and its end (`EngineServer.unheardCall`). */
  unheardCall?: (linkId: string, signal: string | null) => void;
  /** Set by the host: a contact's call that rang with no page attached and was missed (`EngineServer.unheardMissed`). */
  unheardMissed?: (linkId: string, offer: string) => void;
  /** The whole engine, as `EngineServer` says of itself: device-link-only mode is the other kind of peer (WISP 06). */
  readonly gated = false;
  readonly ready: Promise<void>;
  /** The peer database the document had chosen when it started this peer (mock `shared/idb` to read it). */
  readonly database = databaseName();
  readonly node = {
    /** Taken from the control as the peer is made, as `ready` is. */
    restored: engineControl().restored ?? engineControl().ready,
    request: (peer: string, service: string, init: EngineRequestInit) => {
      this.requests.push({ peer, service, init });
      return engineControl().respond(peer, service, init);
    },
    getSettings: () => engineControl().settings ?? {},
    getState: () => ({ settings: engineControl().settings ?? {}, links: engineControl().links ?? [], services: (engineControl().services ?? []).map((s) => ({ ...s, requests: 0 })) }),
    chatView: (linkId: string) => engineControl().links?.find((link) => link.id === linkId),
    setServiceEnabled: ({ serviceId, enabled }: { serviceId: string; enabled: boolean }) => {
      const service = engineControl().services?.find((s) => s.id === serviceId);
      if (service) service.enabled = enabled;
    },
    /** Whether a contact's request for one of this peer's apps is served: the engine's own check (`hostedService`). */
    serves: (serviceId: string, peerPubKeyZ32: string) => {
      const service = engineControl().services?.find((s) => s.id === serviceId);
      return !!service && mayReach(service, peerPubKeyZ32);
    },
    shutdown: async () => {
      this.shutdowns++;
      const control = engineControl();
      if (control.onShutdown) await control.onShutdown();
      control.log.push(`stop ${this.database}`);
    },
    /** "Clear all data", the peer's part: as the engine's, it ends with the peer stopped (node.ts `clearProfileData`). */
    clearProfileData: async () => {
      await this.node.shutdown();
    },
  };

  stop(): Promise<void> {
    return this.node.shutdown();
  }

  constructor(readonly options: unknown) {
    this.ready = engineControl().ready;
    engineControl().servers.push(this);
    engineControl().log.push(`start ${this.database}`);
  }

  attach(client: EngineClientSink, ...rest: unknown[]): void {
    this.attached.push(client);
    this.attachedWith.push(rest);
  }

  /** The peer's attention event, as `EngineServer` hands it on: to the pages attached, or to the host with none. */
  attention(event: AttentionEvent): void {
    const pages = this.attached.filter((client) => !this.detached.includes(client));
    if (pages.length) for (const client of pages) client.post({ kind: "attention", event });
    else this.unheardAttention?.(event);
  }

  /** A contact's call rings with no page attached (an offer), or that ring ends (`null`), as `EngineServer` tells it. */
  ring(linkId: string, signal: string | null): void {
    this.unheardCall?.(linkId, signal);
  }

  /** That ring was missed with no page attached (`offer`, the one it rang with), as `EngineServer` tells it. */
  missed(linkId: string, offer: string): void {
    this.unheardMissed?.(linkId, offer);
  }

  async history(client: EngineClientSink, linkId: unknown): Promise<void> {
    this.histories.push({ client, linkId });
    const messages = typeof linkId === "string" ? engineControl().history?.[linkId] : undefined;
    if (messages) client.post({ kind: "messages", linkId: linkId as string, messages });
  }

  detach(client: EngineClientSink): void {
    this.detached.push(client);
  }

  async handle(client: EngineClientSink, request: RpcRequest): Promise<void> {
    this.handled.push({ client, request });
    // Answered once the call is over, as `EngineServer.handle` does; only the call the extension cares about runs.
    if (request?.kind === "request" && request.method === "clearProfileData") await this.node.clearProfileData();
    const answer = request?.kind === "request" ? engineControl().answer?.(request.method, request.params) : undefined;
    if (answer) client.post({ kind: "response", id: request.id, result: await answer });
  }
}

export const engineServerModule = { EngineServer: FakeEngineServer };
