import { getPlatformHost } from "./platformHost";

export interface PkarrMessage {
  text: string;
  timestamp: number;
  nick?: string;
}

export interface PkarrResolvedBatch {
  messages: PkarrMessage[];
  latestTimestamp: number;
  peerAck: number;
  rawRecordNames: string[];
  encryptedPayloadLength: number;
  packetTimestamp: number;
  messageCount: number;
  callSignal: string | null;
}

export interface CompactMessage {
  t: number;
  m: string;
}

export interface PkarrPlatform {
  createKeypair(): Promise<{ seedB64: string; pubKeyZ32: string }>;
  getPublicKeyFromSeed(seedB64: string): Promise<string>;
  publishMessages(
    seedB64: string,
    messages: CompactMessage[],
    encKeyB64: string,
    ackTimestamp: number,
    nick?: string,
    callSignal?: string,
  ): Promise<number>;
  resolveMessages(publicKeyZ32: string, encKeyB64: string): Promise<PkarrResolvedBatch | null>;
}

export function createKeypair(): Promise<{ seedB64: string; pubKeyZ32: string }> {
  return getPlatformHost().pkarr.createKeypair();
}

export function getPublicKeyFromSeed(seedB64: string): Promise<string> {
  return getPlatformHost().pkarr.getPublicKeyFromSeed(seedB64);
}

export function publishMessages(
  seedB64: string,
  messages: CompactMessage[],
  encKeyB64: string,
  ackTimestamp: number,
  nick?: string,
  callSignal?: string,
): Promise<number> {
  return getPlatformHost().pkarr.publishMessages(seedB64, messages, encKeyB64, ackTimestamp, nick, callSignal);
}

export function resolveMessages(
  publicKeyZ32: string,
  encKeyB64: string,
): Promise<PkarrResolvedBatch | null> {
  return getPlatformHost().pkarr.resolveMessages(publicKeyZ32, encKeyB64);
}
