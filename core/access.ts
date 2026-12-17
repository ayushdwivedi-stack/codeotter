// Organization scope, account roles and repository visibility.
import { OWNER_RE, REPO_RE } from "./config.ts";
import { PB_URL, store } from "./store.ts";
import { forgeUrl, isForgeRepo, repos } from "./git.ts";
import type { Invite, UserRecord } from "./store.ts";

export type Role = "owner" | "admin" | "developer";
export type Access = "owner" | "admin" | "review";
export interface UserView { id: string; name: string; email: string; role: Role | ""; avatar: string }
export interface SessionUser extends UserView { token: string }
export interface Viewer { user?: SessionUser | null; role: Role | "" }
export interface Refusal { error: string; login: boolean }
export type GateResult = (Viewer & { user: SessionUser | null; ok: true }) | (Viewer & { user: SessionUser | null; ok: false; refusal: Refusal });

// <scope>
export function requestOrg(org = "") {
  org = org || "";
  if (org && !OWNER_RE.test(org)) throw new Error("Bad organization");
  return org;
}
export function checkRepoScope(repo: string, org: string) {
  if (!REPO_RE.test(repo) || (isForgeRepo(repo) && !forgeUrl(repo))) throw new Error("Invalid repository");
  if (org && !repo.startsWith(`${org}/`)) throw new Error("Repository is outside the active organization");
}
export async function onboardedRepo(repo = "", org = "") {
  checkRepoScope(String(repo || ""), org);
  if (!(await repos()).includes(repo)) throw new Error("Repository is not onboarded");
}
// </scope>
// <roles>
export const ROLES: readonly Role[] = ["owner", "admin", "developer"];
export const isRole = (x: unknown): x is Role => ROLES.some((r) => r === x);
export const NOT_INVITED = "Not invited: ask an owner for an invite";
export const userView = (rec: UserRecord): UserView => ({ id: rec.id, name: rec.name || rec.username || rec.email?.split("@")[0] || "User", email: rec.email || "", role: rec.role || "", avatar: rec.avatar ? `/api/me/avatar?id=${rec.id}&f=${encodeURIComponent(rec.avatar)}` : "" });
let admitting: Promise<unknown> = Promise.resolve();
export function accessQueue<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = admitting.then(fn);
  admitting = run.catch(() => {});
  return run;
}
export const SSO_PB = "oidc2";
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export const isEmailDomain = (d: string) => DOMAIN_RE.test(d);
export const emailDomainAllowed = (email: string, domains: string[] | undefined) => { const d = String(email || "").toLowerCase().split("@"); return d.length === 2 && !!d[0] && (domains || []).includes(d[1]); };
/** The email an SSO identity is trusted with, or "" unless PocketBase and the IdP both verified it and its domain is allowed. */
export async function ssoEmail(record: UserRecord, rawUser: Record<string, unknown> | undefined): Promise<string> {
  const email = String(record.email || "").toLowerCase();
  const claim = rawUser?.email_verified;
  if (record.verified !== true || !email || (claim !== true && claim !== "true")) return "";
  return emailDomainAllowed(email, (await store.getSetting("sso"))?.domains) ? email : "";
}
export const admit = (record: UserRecord, providers: string[], username = "", directoryEmail = ""): Promise<Role | ""> => accessQueue(() => admitOne(record, providers, username, directoryEmail));
async function admitOne(record: UserRecord, providers: string[], username: string, directoryEmail = ""): Promise<Role | ""> {
  if (record.role) return record.role;
  let role: Role = "owner";
  if ((await store.users()).some((u) => u.role === "owner")) {
    const login = String(username || "").toLowerCase();
    const email = record.verified === true && record.email ? String(record.email).toLowerCase() : "";
    const sso = providers.includes(SSO_PB) ? (await store.getSetting("sso")) || {} : null;
    const directory = String(directoryEmail || "").toLowerCase();
    const entra = providers.includes("microsoft") || (sso && emailDomainAllowed(directory, sso.domains)) ? directory : "";
    const emailMatch = (i: Invite) => (i.pb === "github" ? !!email && i.login === email : i.pb === "microsoft" || i.pb === SSO_PB ? !!entra && i.login === entra : false);
    const hit = ((await store.getSetting("invites")) || []).find((i) => providers.includes(i.pb) && (i.login.includes("@") ? emailMatch(i) : !!login && i.login === login));
    if (!hit && !(sso?.autoAdmit && entra)) return "";
    role = hit ? hit.role : "developer";
    if (role === "developer") await store.setSetting("access", { ...((await store.getSetting("access")) || {}), [record.id]: hit?.repos || [] });
    if (hit) await store.setSetting("invites", ((await store.getSetting("invites")) || []).filter((i) => i.id !== hit.id));
  }
  await store.setRole(record.id, role);
  record.role = role;
  return role;
}
export async function currentUser(token: string | undefined): Promise<SessionUser | null> {
  if (!token || !PB_URL) return null;
  const r = await store.authRefresh(token);
  if (!r) return null;
  if (!r.record.role) return null;
  return { ...userView(r.record), token: r.token };
}
const hasUsers = async () => (PB_URL ? (await store.users()).length > 0 : false);
export const RECOVERY = process.env.PR_SCORER_RECOVERY === "1";
export const effectiveRole = async (user: { role?: Role | "" } | null | undefined): Promise<Role | ""> => user?.role || (RECOVERY || !PB_URL || !(await hasUsers()) ? "owner" : "");
export const allowed = (role: Role | "", access: Access | string): boolean => (access === "owner" ? role === "owner" : access === "admin" ? role === "owner" || role === "admin" : access === "review" ? isRole(role) : true);
export async function gate(token: string | undefined, access: Access = "admin"): Promise<GateResult> {
  const user = await currentUser(token);
  const role = await effectiveRole(user);
  if (allowed(role, access)) return { user, role, ok: true };
  return { user, role, ok: false, refusal: { error: user ? `This needs the ${access} role` : "Sign in to continue", login: !user } };
}
export async function ssoRequired(): Promise<boolean> {
  if (RECOVERY || !PB_URL || !(await store.getSetting("sso"))?.require) return false;
  const m = await store.authMethods();
  return !!m.oauth2?.enabled && m.oauth2.providers.some((p) => p.name === SSO_PB);
}
// </roles>
// <visibility>
export const seesAll = (g: Viewer) => g.role === "owner" || g.role === "admin";
const forbidden = (msg: string) => Object.assign(new Error(msg), { status: 403 });
export async function visibleRepos(g: Viewer): Promise<string[]> {
  const rs = await repos();
  if (seesAll(g)) return rs;
  if (g.role !== "developer" || !g.user) return [];
  const mine = ((await store.getSetting("access")) || {})[g.user.id] || [];
  return rs.filter((r) => mine.includes(r));
}
const canSeeRepo = async (g: Viewer, repo: string) => seesAll(g) || (await visibleRepos(g)).includes(repo);
export async function assertRepo(g: Viewer, repo: string) {
  if (!(await canSeeRepo(g, repo))) throw forbidden("Repository is not assigned to your account");
}
export async function developerBlocked(token: string | undefined, repo: string) {
  const user = await currentUser(token);
  return user?.role === "developer" && !(await canSeeRepo({ user, role: user.role }, repo));
}
// </visibility>
