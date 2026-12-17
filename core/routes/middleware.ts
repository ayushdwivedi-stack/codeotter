// Middleware and helpers shared by the routes.
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { getCookie, setCookie } from "hono/cookie";
import { APP_URL } from "../config.ts";
import { gate as decide } from "../access.ts";
import { actorOf, withActor } from "../audit.ts";
import type { Access, GateResult } from "../access.ts";

export type Viewer = Extract<GateResult, { ok: true }>;
export type Env = { Variables: { viewer: Viewer } };

export const session = (c: Context) => getCookie(c, "pr_auth");

export const cookie = (c: Context, name: string, value: string, maxAge: number) =>
  setCookie(c, name, value, { path: "/", httpOnly: true, sameSite: "Lax", maxAge, secure: APP_URL.startsWith("https") });

export const gate = <E extends Env = Env>(level: Access | ((c: Context<E>) => Access)) =>
  createMiddleware<E>(async (c, next) => {
    const g = await decide(session(c), typeof level === "function" ? level(c) : level);
    if (!g.ok) return c.json(g.refusal, 403);
    c.set("viewer", g);
    await withActor(actorOf(g.user), next);
  });

export const sameSite = createMiddleware(async (c, next) => {
  if (c.req.header("sec-fetch-site") === "cross-site") return c.json({ error: "Cross-site request refused" }, 403);
  await next();
});

export const own = <T extends object>(table: T, key: string): T[keyof T] | false => Object.hasOwn(table, key) && table[key as keyof T];

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const jsonBody = async (c: Context): Promise<Record<string, unknown>> => {
  const text = await c.req.text();
  return text ? JSON.parse(text) : {};
};
