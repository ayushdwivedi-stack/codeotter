// Settings page routes.
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { OWNER_RE } from "../config.ts";
import { SETTINGS_PAGES } from "../settings-pages.ts";
import { onboardedRepo } from "../access.ts";
import { auditAction, auditSettings } from "../audit.ts";
import { cookie, gate, jsonBody, own } from "./middleware.ts";
import type { Env, Viewer } from "./middleware.ts";

export type SettingsScope = { org: string; repo: string };
type SettingsAction = (body: Record<string, unknown>, ctx: { setCookie: (name: string, value: string, maxAge: number) => void }, scope: SettingsScope, user: Viewer["user"]) => Promise<unknown>;
type SettingsPage = {
  access?: string;
  load: (scope: SettingsScope, user: Viewer["user"], view?: Record<string, unknown>) => Promise<unknown>;
  save: (body: Record<string, unknown>, scope: SettingsScope, user: Viewer["user"]) => Promise<unknown>;
  test?: () => Promise<unknown>;
  actions?: Record<string, SettingsAction>;
};
type SettingsEnv = { Variables: Env["Variables"] & { page: SettingsPage; scope: SettingsScope } };
const PAGES: Record<string, SettingsPage> = SETTINGS_PAGES;

export const settings = new Hono<SettingsEnv>();

const page = createMiddleware<SettingsEnv>(async (c, next) => {
  const id = c.req.param("page") || "";
  const p = own(PAGES, id);
  if (!p) throw new Error(`No settings page ${c.req.param("page")}`);
  c.set("page", p);
  await next();
});
const access = gate<SettingsEnv>((c) => { const a = c.get("page").access; return a === "owner" ? "owner" : a === "review" ? "review" : "admin"; });
const scope = createMiddleware<SettingsEnv>(async (c, next) => {
  const s = { org: c.req.query("org") || "", repo: c.req.query("repo") || "" };
  if (s.org && !OWNER_RE.test(s.org)) throw new Error("Bad organization");
  if (s.repo) await onboardedRepo(s.repo, s.org);
  c.set("scope", s);
  await next();
});

settings.get("/:page{[a-z]+}", page, access, scope, async (c) => c.json(await c.get("page").load(c.get("scope"), c.get("viewer").user)));

settings.post("/:page{[a-z]+}", page, access, scope, async (c) => {
  const p = c.get("page"), s = c.get("scope"), user = c.get("viewer").user;
  const body = await jsonBody(c);
  await p.save(body, s, user);
  await auditSettings(c.req.param("page"), body, s);
  return c.json(await p.load(s, user, body));
});

settings.post("/:page{[a-z]+}/:action{[a-z]+}", page, access, scope, async (c) => {
  const p = c.get("page"), id = c.req.param("action");
  if (id === "test" && typeof p.test === "function") return c.json(await p.test());
  const action = own(p.actions || {}, id);
  if (!action) throw new Error(`No action ${id} on ${c.req.param("page")}`);
  const body = await jsonBody(c);
  const result = await action(body, { setCookie: (name, value, maxAge) => cookie(c, name, value, maxAge) }, c.get("scope"), c.get("viewer").user);
  await auditAction(c.req.param("page"), id, body, c.get("scope"));
  return c.json(result);
});

settings.on(["GET", "PUT", "PATCH", "DELETE"], "/:page{[a-z]+}/:action{[a-z]+}", page, access, (c) => c.json({ error: "POST only" }, 405));
