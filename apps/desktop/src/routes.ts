import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * The contract for a screen's own API routes. Each screen module (home.ts, receiptsList.ts, connections.ts) exports
 * one `ScreenRoutes` function; server.ts calls them in turn and stops at the first that returns true. The server has
 * already checked the host, origin, and (for writes) same-origin and JSON before a route runs.
 */
export interface RouteHelpers {
  /** The project this Desktop was opened in. */
  projectRoot: string;
  /** The Notched checkout Desktop runs from (where the built hook and default settings live). */
  notchedRoot: string;
  readJsonBody(request: IncomingMessage): Promise<unknown>;
  sendJson(response: ServerResponse, status: number, payload: unknown): void;
  /** Throw to answer with this status and message as { error }. */
  fail(status: number, message: string): never;
  /**
   * Single-use previews for writes: `remember` stores a plan and returns a token valid for two minutes; `take`
   * returns and forgets it (undefined when unknown, used, or expired). A write must preview first, then apply with
   * { token, confirm: true }.
   */
  previews: {
    remember(kind: string, plan: unknown): string;
    take(kind: string, token: string): unknown;
  };
}

export type ScreenRoutes = (url: URL, method: string, request: IncomingMessage, response: ServerResponse, helpers: RouteHelpers) => Promise<boolean>;
