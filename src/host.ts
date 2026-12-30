/** Host-neutral model of a transcript message (OpenCode 1.x and 2.x adapters both produce it). */
export interface NPart {
  type: "text" | "reasoning" | "tool";
  text?: string;
  /** Text meant for the UI only (e.g. command replies); never sent to a model. */
  ignored?: boolean;
  tool?: string;
  input?: unknown;
  /** Set once the tool call finished successfully. */
  output?: string;
  /** Set when the tool call failed. */
  error?: string;
}

export interface NMessage {
  id: string;
  role: "user" | "assistant" | "other";
  /** Assistant messages still streaming are excluded from reviews. */
  complete: boolean;
  /** True for messages this plugin injected (advice, cards, continuations). */
  advisor?: boolean;
  label?: string;
  cost?: number;
  tokens?: number;
  parts: NPart[];
}

/** How a delivered note reaches the primary session. */
export type DeliveryMode = "steer" | "wake" | "card";

/** Title prefix of advisor child sessions; identifies them even after a restart. */
export const ADVISOR_TITLE_PREFIX = "[advisor] ";

export type SessionKind = "main" | "subagent" | "advisor";

export const sessionKindOf = (info: { parentID?: string; title?: string } | undefined): SessionKind =>
  !info?.parentID ? "main" : info.title?.startsWith(ADVISOR_TITLE_PREFIX) ? "advisor" : "subagent";

export type Level = "info" | "warn" | "error";

export interface Host {
  /** True when the host can inject into a running turn (no hook-based steering needed). */
  readonly nativeSteer: boolean;
  messages(sessionID: string): Promise<NMessage[]>;
  sessionKind(sessionID: string): Promise<SessionKind>;
  createChild(parentID: string, title: string, agent: string): Promise<string>;
  /** Sends the delta to the advisor session and resolves when its run finished; rejects on failure. */
  review(childID: string, agent: string, text: string): Promise<void>;
  abort(sessionID: string): Promise<void>;
  remove(sessionID: string): Promise<void>;
  /** "steer" injects into the running turn, "wake" starts a turn, "card" records without waking. */
  send(sessionID: string, text: string, mode: DeliveryMode): Promise<void>;
  toast(message: string): void;
  /** Shows a command reply to the user without invoking the model. */
  reply(sessionID: string, text: string): Promise<void>;
  log(level: Level, message: string, extra?: Record<string, unknown>): void;
}

export type HostEvent =
  | { type: "busy"; sessionID: string; busy: boolean }
  | { type: "turn"; sessionID: string }
  | { type: "idle"; sessionID: string }
  | { type: "compacted"; sessionID: string }
  | { type: "deleted"; sessionID: string }
  | { type: "interrupted"; sessionID: string }
  | { type: "user-prompt"; sessionID: string };
