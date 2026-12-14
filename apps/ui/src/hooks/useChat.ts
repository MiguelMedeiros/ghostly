import type { LinkPreview } from "@ghostly/core";
import { getPlatformHost } from "../lib/platformHost";
import type { ChatMessage, ChatParams, ChatTechInfo, ConnectionStatus } from "../lib/types";

export interface ChatSessionView {
  messages: ChatMessage[];
  /** `messages` are this chat's stored ones: what they are now is its history, what comes after is news. */
  loaded: boolean;
  status: ConnectionStatus;
  lastSync: number | null;
  isSending: boolean;
  sendMessage: (
    text: string,
    extra?: { preview?: LinkPreview; replyTo?: string; onSent?: (messageId: string) => void },
  ) => Promise<string | null>;
  burn: () => void;
  setNick: (nick: string) => void;
  isBurned: boolean;
  techInfo: ChatTechInfo;
  peerAck: number;
  forceRefresh: () => void;
  incomingCallSignal: string | null;
  callHandledElsewhere: number;
  setCallSignal: (signal: string | null) => Promise<void>;
  callOfferHeld: ((ts: number) => void) | undefined;
  setChatFastPoll: (fast: boolean) => void;
  addSystemMessage: (msg: ChatMessage) => void;
  addMissedCallMessage: (msg: ChatMessage, options: { rang?: string; seen?: boolean }) => string | undefined;
  uncountMissedCall: (line: string) => void;
  deleteMessage: (messageId: string) => void;
  pollCountdown: {
    remaining: number;
    total: number;
    isPolling: boolean;
  };
}

export type UseChatHook = (params: ChatParams | null) => ChatSessionView;

export function useChat(params: ChatParams | null): ChatSessionView {
  const { useChat: usePlatformChat } = getPlatformHost();
  return usePlatformChat(params);
}
