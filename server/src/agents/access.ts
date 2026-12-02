import { createHmac, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env";

// Access control for the Agenten-Terminal.
//
// - AGENTS_TERMINAL_TOKEN set: a device logs in once with that code and gets an
//   HttpOnly cookie. Every terminal route (incl. the SSE stream) needs it.
// - Not set: the terminal only works from this machine.
//
// "This machine" must survive the Vite dev proxy: the proxy connects from
// 127.0.0.1, so the socket address alone would let every device in the network
// through. The proxy is configured with xfwd (web/vite.config.ts) and appends the
// real client address to X-Forwarded-For; a request only counts as local when the
// socket AND every forwarded hop are loopback. Spoofing does not help: the proxy
// appends the real address after anything the client sends.

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
export const SESSION_COOKIE = "agents_session";
const SESSION_MAX_AGE_S = 60 * 60 * 24 * 30;
/** Custom header the terminal sends on every write; forces a CORS preflight so other websites cannot fire POSTs. */
export const CLIENT_HEADER = "x-agents-client";

const isLoopback = (ip: string | undefined) => !!ip && LOOPBACK.has(ip.trim());

export function isLocalRequest(req: Request): boolean {
  if (!isLoopback(req.socket.remoteAddress)) return false;
  const forwarded = req.header("x-forwarded-for");
  if (!forwarded) return true;
  return forwarded.split(",").every((hop) => isLoopback(hop));
}

/** Real client address (last proxy hop when the request came through the local proxy). */
export function clientAddress(req: Request): string {
  const socket = req.socket.remoteAddress ?? "unknown";
  if (!isLoopback(socket)) return socket;
  const hops = (req.header("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  return hops[hops.length - 1] ?? socket;
}

export function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Cookie value "<expiry>.<hmac>": signed with the token (the token itself never sits in the
 * browser) and checked for expiry on the server, so a copied cookie stops working after 30 days.
 * Changing AGENTS_TERMINAL_TOKEN logs out every device at once.
 */
function signSession(token: string, expiresAt: number): string {
  const mac = createHmac("sha256", token).update(`agenten-terminal-session-v2.${expiresAt}`).digest("hex");
  return `${expiresAt}.${mac}`;
}

function verifySession(token: string, value: string): boolean {
  const expiresAt = Number(value.split(".")[0]);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  return safeEqual(value, signSession(token, expiresAt));
}

function readCookie(req: Request, name: string): string | null {
  const header = req.header("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function hasValidSession(req: Request): boolean {
  const token = env.agents.terminalToken;
  if (!token) return false;
  const cookie = readCookie(req, SESSION_COOKIE);
  return !!cookie && verifySession(token, cookie);
}

export type TerminalAccess = "local" | "session" | "login_required" | "local_only";

export function terminalAccess(req: Request): TerminalAccess {
  if (env.agents.terminalToken) return hasValidSession(req) ? "session" : "login_required";
  return isLocalRequest(req) ? "local" : "local_only";
}

/** Guards every terminal (browser) route. */
export function requireTerminalAccess(req: Request, res: Response, next: NextFunction) {
  const access = terminalAccess(req);
  if (access === "login_required") return res.status(401).json({ error: "Bitte Zugangscode eingeben", code: access });
  if (access === "local_only") {
    return res.status(403).json({
      error: "Das Terminal ist nur auf diesem Rechner freigegeben. Für andere Geräte AGENTS_TERMINAL_TOKEN setzen.",
      code: access,
    });
  }
  if (req.method !== "GET" && req.header(CLIENT_HEADER) !== "terminal") {
    return res.status(403).json({ error: "Anfrage nicht vom Terminal" });
  }
  next();
}

// Simple brute-force brake for the login: 10 wrong codes per address per 15 minutes.
const failures = new Map<string, { count: number; until: number }>();
const WINDOW_MS = 15 * 60 * 1000;

export function loginHandler(req: Request, res: Response) {
  const token = env.agents.terminalToken;
  if (!token) return res.status(400).json({ error: "Kein Zugangscode eingerichtet" });
  if (req.header(CLIENT_HEADER) !== "terminal") return res.status(403).json({ error: "Anfrage nicht vom Terminal" });

  const who = clientAddress(req);
  const entry = failures.get(who);
  if (entry && entry.until > Date.now() && entry.count >= 10) {
    return res.status(429).json({ error: "Zu viele Fehlversuche. Bitte später erneut versuchen." });
  }

  const given = typeof req.body?.code === "string" ? req.body.code : "";
  if (!safeEqual(given, token)) {
    const fresh = !entry || entry.until <= Date.now();
    failures.set(who, { count: fresh ? 1 : entry!.count + 1, until: fresh ? Date.now() + WINDOW_MS : entry!.until });
    return res.status(401).json({ error: "Zugangscode falsch", code: "login_required" });
  }

  failures.delete(who);
  res.cookie(SESSION_COOKIE, signSession(token, Date.now() + SESSION_MAX_AGE_S * 1000), {
    httpOnly: true,
    sameSite: "strict",
    // Behind a TLS reverse proxy Express only sees http; the forwarded proto still marks the cookie Secure.
    // (Trusting the header here can only make the cookie stricter, never weaker.)
    secure: req.secure || req.header("x-forwarded-proto")?.split(",")[0].trim() === "https",
    path: "/api/agents",
    maxAge: SESSION_MAX_AGE_S * 1000,
  });
  res.json({ ok: true });
}

export function logoutHandler(_req: Request, res: Response) {
  res.clearCookie(SESSION_COOKIE, { path: "/api/agents" });
  res.json({ ok: true });
}

/** Guards POST /inbound (the agents' side). */
export function requireInboundToken(req: Request, res: Response, next: NextFunction) {
  const expected = env.agents.inboundToken;
  if (!expected) {
    // Demo mode: allow local testing without a token, but only from this machine (proxy-aware).
    if (isLocalRequest(req)) return next();
    return res.status(403).json({ error: "AGENTS_INBOUND_TOKEN ist nicht gesetzt" });
  }
  const given = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!safeEqual(given, expected)) return res.status(401).json({ error: "Ungültiges Token" });
  next();
}
