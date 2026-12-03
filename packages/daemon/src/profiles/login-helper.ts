/**
 * Sign-in helper (dates and the person's own list): the
 * person picks a name (profile), optionally the Chrome profile's Google sign-in, and types the addresses of
 * the sites they use (no list of named sites is offered); the daemon opens those pages (usually the home page)
 * as tabs of one window the person controls (a user-owned Space: Manual, no CDP input), so each site sees
 * this browser once and sets its usual first-visit state. The person signs in there themselves if they want,
 * then marks the sites they signed in to. A mark is only the person's word and is shown as "marked".
 *
 * What it never does: read, keep, type or move passwords, cookies or tokens; import from another browser
 * or Chrome profile; check whether a sign-in worked; fetch anything (no remote lists, no telemetry: works on
 * closed networks). The only thing kept is per profile and site: the page opened and two dates, last opened
 * and last marked (`<dataRoot>/login-helper.json`, 0600, schema 3).
 *
 * @module
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataRoot, HOSTAPI_ERROR } from "@wwt/protocol";
import type { PlatformInfo } from "@wwt/protocol";

/** A page the helper can open by id. `id` is also its i18n key (`login.site.<id>`). */
export interface LoginSite {
  id: string;
  url: string;
}

/**
 * The pages of the six sites an older version offered by name.
 * Nothing is offered by name any more, and nothing from that list is carried over: when an older
 * `login-helper.json` is first read, an entry whose key is one of these origins and whose page is exactly
 * one of these addresses is dropped (see {@link LoginHelper}'s `read`). Only the list is touched, never the
 * browser's sign-ins.
 */
const OLDER_PRESET_PAGES: readonly string[] = [
  "https://www.google.com/",
  "https://www.naver.com/",
  "https://www.kakao.com/",
  "https://www.coupang.com/",
  "https://github.com/",
  "https://www.microsoft.com/",
];

/** An entry that an older version put there from its list of named sites (same origin, exactly that page). */
function isOlderPreset(key: string, url: string): boolean {
  try {
    const page = new URL(url).href;
    return OLDER_PRESET_PAGES.includes(page) && key === new URL(page).origin;
  } catch {
    return false;
  }
}

/**
 * The one step offered from the start: the Chrome profile's own Google sign-in (Chrome's settings page,
 * where the person signs in themselves). It signs the profile in to Google services and lets Chrome fill
 * saved passwords, also in windows the agent uses. Off unless the person picks it. Key `chrome`.
 */
export const CHROME_ACCOUNT: LoginSite = { id: "chrome", url: "chrome://settings/people" };

/** At most this many tabs per open. */
export const LOGIN_MAX_SITES = 12;

/** A site not opened or marked for this many days is flagged "check again". */
export const LOGIN_RECHECK_DAYS = 30;

/** A resolved pick: `chrome`, or the origin of an address the person typed, and the page to open. */
export interface LoginPick {
  key: string;
  url: string;
}

/** One pick as given: `chrome` or an address (`{site}` is the same; other fields are ignored). */
export type LoginItem = string | { site: string };

/**
 * An address as typed → URL. No scheme means `https://` (`intranet.corp:8443/portal` →
 * `https://intranet.corp:8443/portal`); type `http://` for a site without TLS. Only http(s), with a host and
 * no user name or password in it.
 */
export function parseLoginAddress(item: string): URL | string {
  const v = item.trim();
  // "word:" followed by a non-digit is a scheme (javascript:, file:, mailto:); "host:8080" is a port
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(v);
  let u: URL;
  try {
    u = new URL(hasScheme ? v : `https://${v}`);
  } catch {
    return `not a site address: ${item}`;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `not an http(s) address: ${item}`;
  if (u.username || u.password) return `addresses with a user name or password are not accepted: ${u.protocol}//${u.host}`;
  if (!u.hostname) return `not a site address: ${item}`;
  return u;
}

/**
 * Picks → pages to open. Each item is `chrome` or an address (with or without `https://`); an address's
 * key is its origin and its page is the address as typed (usually the home page). Duplicates are dropped.
 * There is no list of named sites. Returns an error string for bad input.
 */
export function resolveLoginSites(items: readonly LoginItem[]): LoginPick[] | string {
  const out: LoginPick[] = [];
  for (const raw of items) {
    const item = String(typeof raw === "string" ? raw : (raw?.site ?? "")).trim();
    if (!item) continue;
    let pick: LoginPick;
    if (item.toLowerCase() === CHROME_ACCOUNT.id) {
      pick = { key: CHROME_ACCOUNT.id, url: CHROME_ACCOUNT.url };
    } else {
      const u = parseLoginAddress(item);
      if (typeof u === "string") return u;
      pick = { key: u.origin, url: u.href };
    }
    if (!out.some((p) => p.key === pick.key)) out.push(pick);
  }
  if (out.length === 0) return "pick at least one site";
  // the Chrome account page goes first: it is the first step of the helper
  out.sort((a, b) => Number(b.key === CHROME_ACCOUNT.id) - Number(a.key === CHROME_ACCOUNT.id));
  if (out.length > LOGIN_MAX_SITES) return `at most ${LOGIN_MAX_SITES} sites at a time`;
  return out;
}

/** The person's ticks: profile id → site key → ISO date (each site's `doneAt`; the older shape). */
export type LoginMarks = Record<string, Record<string, string>>;

/** What is kept per site: the page opened and two dates. Nothing about the sign-in itself. */
export interface LoginRecord {
  url: string;
  /** Last time the helper opened it. */
  openedAt?: string;
  /**
   * Last time the person marked it as signed in. Only their word: nothing checks the browser (no cookies are
   * read), so screens call it "marked", never "signed in".
   */
  doneAt?: string;
}

/** A site as listed by `login.sites`. */
export interface LoginEntry extends LoginRecord {
  key: string;
  /** Not opened or marked for {@link LOGIN_RECHECK_DAYS} days: suggest opening it again. */
  recheck: boolean;
}

/** Stored: profile id → site key → record. */
type Store = Record<string, Record<string, LoginRecord>>;

/** What the helper needs from the daemon. */
export interface LoginHost {
  /** Profile ids that exist (an unknown id is refused). */
  profileIds(): Promise<string[]>;
  /** Default profile id. */
  defaultProfileId(): Promise<string>;
  /**
   * Opens `urls` as tabs of the profile's sign-in window: a user-owned Space (Manual, no CDP input),
   * reused while it is open. Launches that profile's Chrome if needed.
   */
  openLoginSpace(profileId: string, urls: readonly string[]): Promise<number>;
  /** `window.show`. */
  showWindow(spaceId: number): Promise<void>;
}

/** Error with a numeric host API code (kept by the host API layer's `mapped`). */
export class LoginHelperError extends Error {
  readonly code: number;
  constructor(kind: "INVALID_PARAMS" | "PROFILE_NOT_FOUND", message: string) {
    super(message);
    this.code = HOSTAPI_ERROR[kind];
  }
}

/** `<dataRoot>/login-helper.json`. */
export function loginMarksFile(p: PlatformInfo): string {
  return join(dataRoot(p), "login-helper.json");
}

/** `login.sites` result. */
export interface LoginSitesInfo {
  account: LoginSite;
  /** Per profile, the sites kept so far, last used first. */
  entries: Record<string, LoginEntry[]>;
  marks: LoginMarks;
  recheckDays: number;
}

/** Sign-in helper logic (host API `login.*`, CLI `setup`). */
export class LoginHelper {
  constructor(
    private readonly host: LoginHost,
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * `login.sites`: the optional Google account step, and per profile the sites the person added so far with
   * their dates (`entries`, last used first). `marks` is the same marks in the older shape.
   */
  async sites(): Promise<LoginSitesInfo> {
    const store = this.read();
    const now = this.now().getTime();
    const entries: Record<string, LoginEntry[]> = {};
    const marks: LoginMarks = {};
    const lastOf = (r: LoginRecord): number => Math.max(Date.parse(r.openedAt ?? "") || 0, Date.parse(r.doneAt ?? "") || 0);
    for (const [pid, rows] of Object.entries(store)) {
      const list: LoginEntry[] = [];
      for (const [key, r] of Object.entries(rows)) {
        const last = lastOf(r);
        list.push({ key, ...r, recheck: last > 0 && now - last > LOGIN_RECHECK_DAYS * 86_400_000 });
        if (r.doneAt) (marks[pid] ??= {})[key] = r.doneAt;
      }
      list.sort((a, b) => lastOf(b) - lastOf(a) || a.key.localeCompare(b.key));
      if (list.length) entries[pid] = list;
    }
    return { account: { ...CHROME_ACCOUNT }, entries, marks, recheckDays: LOGIN_RECHECK_DAYS };
  }

  /**
   * `login.open`: opens the pages in the profile's sign-in window and shows it, and keeps each site in the
   * person's list with the page and the date it was opened.
   */
  async open(params: { profileId?: string; sites: readonly LoginItem[] }): Promise<{ profileId: string; spaceId: number; opened: LoginPick[] }> {
    const picks = resolveLoginSites(params.sites);
    if (typeof picks === "string") throw new LoginHelperError("INVALID_PARAMS", picks);
    const profileId = await this.profile(params.profileId);
    const spaceId = await this.host.openLoginSpace(profileId, picks.map((p) => p.url));
    await this.host.showWindow(spaceId);
    const store = this.read();
    const rows = (store[profileId] ??= {});
    const stamp = this.now().toISOString();
    for (const p of picks) rows[p.key] = { ...rows[p.key], url: p.url, openedAt: stamp };
    this.write(store);
    return { profileId, spaceId, opened: picks };
  }

  /**
   * `login.mark`: the person marks these sites as signed in (`done: true`, dated now) or takes that back
   * (`done: false`). Other sites are left as they are. Nothing is checked against the browser.
   */
  async mark(params: { profileId?: string; keys: readonly string[]; done: boolean }): Promise<{ profileId: string; entries: LoginEntry[] }> {
    const profileId = await this.profile(params.profileId);
    const keys = this.keys(params.keys);
    const store = this.read();
    const rows = (store[profileId] ??= {});
    const stamp = this.now().toISOString();
    for (const k of keys) {
      const r: LoginRecord = { ...(rows[k.key] ?? { url: k.url }) };
      if (params.done) r.doneAt = stamp;
      else delete r.doneAt;
      rows[k.key] = r;
    }
    this.write(store);
    return { profileId, entries: (await this.sites()).entries[profileId] ?? [] };
  }

  /** `login.forget`: drops sites from the helper's list (only its own note; the browser is not touched). */
  async forget(params: { profileId?: string; keys: readonly string[] }): Promise<{ profileId: string; entries: LoginEntry[] }> {
    const profileId = await this.profile(params.profileId);
    const keys = this.keys(params.keys);
    const store = this.read();
    for (const k of keys) delete store[profileId]?.[k.key];
    this.write(store);
    return { profileId, entries: (await this.sites()).entries[profileId] ?? [] };
  }

  /**
   * `login.done` (older form): the person's ticks for that profile, replacing the earlier ones. A tick kept
   * from before keeps its date; sites not given lose their tick (and are dropped if never opened).
   */
  async done(params: { profileId?: string; marked: readonly string[] }): Promise<{ profileId: string; marks: Record<string, string> }> {
    const profileId = await this.profile(params.profileId);
    const keys = params.marked.length ? this.keys(params.marked) : [];
    const store = this.read();
    const rows = store[profileId] ?? {};
    const stamp = this.now().toISOString();
    const next: Record<string, LoginRecord> = {};
    for (const [key, r] of Object.entries(rows)) {
      if (keys.some((k) => k.key === key)) continue;
      const { doneAt: _dropped, ...rest } = r;
      if (rest.openedAt) next[key] = rest;
    }
    for (const k of keys) next[k.key] = { ...(rows[k.key] ?? { url: k.url }), doneAt: rows[k.key]?.doneAt ?? stamp };
    store[profileId] = next;
    this.write(store);
    const marks = Object.fromEntries(Object.entries(next).flatMap(([k, r]) => (r.doneAt ? [[k, r.doneAt] as const] : [])));
    return { profileId, marks };
  }

  private keys(items: readonly string[]): LoginPick[] {
    const r = resolveLoginSites(items);
    if (typeof r === "string") throw new LoginHelperError("INVALID_PARAMS", r);
    return r;
  }

  private async profile(id: string | undefined): Promise<string> {
    if (id === undefined || id === "") return this.host.defaultProfileId();
    if (!(await this.host.profileIds()).includes(id)) throw new LoginHelperError("PROFILE_NOT_FOUND", `no profile ${id}`);
    return id;
  }

  /**
   * Reads the file: schema 3 (`profiles`), schema 2 (the same) or schema 1 (`marks`: key → date, read as
   * `doneAt`). A file from before schema 3 is cleaned once, then rewritten as schema 3: an entry an older
   * version put there from its list of named sites (a site's short name, or that site's home page as an
   * address) is dropped, never carried over as a site of the person's own (a person who typed the same
   * address cannot be told apart and adds it again if they want it). An older `category` is dropped too.
   * Entries the person typed (other addresses) and the Google sign-in step (`chrome`) stay. Schema 3 files
   * are never cleaned, so such an address can be added again.
   */
  private read(): Store {
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const later = (a?: string, b?: string): string | undefined => (!a ? b : !b ? a : (Date.parse(b) || 0) > (Date.parse(a) || 0) ? b : a);
    let clean = false;
    const out: Store = {};
    const put = (p: string, key: string, rec: LoginRecord): void => {
      if (key !== CHROME_ACCOUNT.id && !/^https?:\/\//.test(key)) return; // nothing else is a site key (older ids go)
      if (clean && key !== CHROME_ACCOUNT.id && isOlderPreset(key, rec.url)) return;
      const rows = (out[p] ??= {});
      const had = rows[key];
      const next: LoginRecord = { url: had?.url ?? rec.url };
      const openedAt = later(had?.openedAt, rec.openedAt);
      const doneAt = later(had?.doneAt, rec.doneAt);
      if (openedAt) next.openedAt = openedAt;
      if (doneAt) next.doneAt = doneAt;
      rows[key] = next;
    };
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8")) as { schema?: unknown; profiles?: unknown; marks?: unknown };
      clean = typeof j.schema !== "number" || j.schema < 3;
      if (j.profiles && typeof j.profiles === "object") {
        for (const [p, rows] of Object.entries(j.profiles as Record<string, unknown>)) {
          if (!rows || typeof rows !== "object") continue;
          for (const [key, v] of Object.entries(rows as Record<string, unknown>)) {
            if (!v || typeof v !== "object") continue;
            const o = v as Record<string, unknown>;
            const rec: LoginRecord = { url: str(o.url) ?? (key === CHROME_ACCOUNT.id ? CHROME_ACCOUNT.url : key) };
            const openedAt = str(o.openedAt);
            const doneAt = str(o.doneAt);
            if (openedAt) rec.openedAt = openedAt;
            if (doneAt) rec.doneAt = doneAt;
            put(p, key, rec);
          }
        }
      } else if (j.marks && typeof j.marks === "object") {
        for (const [p, m] of Object.entries(j.marks as Record<string, unknown>)) {
          if (!m || typeof m !== "object") continue;
          for (const [key, d] of Object.entries(m as Record<string, unknown>)) {
            const s = str(d);
            if (s) put(p, key, { url: key === CHROME_ACCOUNT.id ? CHROME_ACCOUNT.url : key, doneAt: s });
          }
        }
      }
      if (clean) {
        try {
          this.write(out); // once: the cleaned list is kept as schema 3
        } catch {
          /* read-only data folder: cleaned in memory again at the next read */
        }
      }
    } catch {
      /* no file yet, or unreadable: start empty */
    }
    return out;
  }

  private write(store: Store): void {
    for (const [p, rows] of Object.entries(store)) if (!Object.keys(rows).length) delete store[p];
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ schema: 3, profiles: store }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/**
 * CLI commands behind `btwin setup` (the CLI asks the questions; these answer with one JSON line):
 * `login.sites` → `{account, entries, marks, recheckDays, profiles:[{id, role?, isDefault}]}`,
 * `login.open {profileId?, sites}`, `login.mark {profileId?, keys, done}`, `login.forget {profileId?, keys}`,
 * `login.done {profileId?, marked}`. Errors: message on stderr, exit 1 (2 for bad input).
 */
export function loginCommands(
  helper: Pick<LoginHelper, "sites" | "open" | "done" | "mark" | "forget">,
  profiles?: () => Promise<{ id: string; role?: string; isDefault: boolean }[]>,
): Record<string, (args: Record<string, unknown>, io: { stdout(t: string): void; stderr(t: string): void }) => Promise<number>> {
  const run = async (io: { stdout(t: string): void; stderr(t: string): void }, fn: () => Promise<unknown>): Promise<number> => {
    try {
      io.stdout(JSON.stringify(await fn()) + "\n");
      return 0;
    } catch (e) {
      io.stderr(`error: ${(e as Error).message}\n`);
      return e instanceof LoginHelperError && e.code === HOSTAPI_ERROR.INVALID_PARAMS ? 2 : 1;
    }
  };
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  const items = (v: unknown): LoginItem[] => (Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? { site: String((x as { site?: unknown }).site ?? "") } : String(x))) : []);
  const id = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  return {
    "login.sites": (_a, io) => run(io, async () => ({ ...(await helper.sites()), profiles: profiles ? await profiles() : [] })),
    "login.open": (a, io) => run(io, () => helper.open({ profileId: id(a.profileId), sites: items(a.sites) })),
    "login.mark": (a, io) => run(io, () => helper.mark({ profileId: id(a.profileId), keys: strings(a.keys), done: a.done !== false })),
    "login.forget": (a, io) => run(io, () => helper.forget({ profileId: id(a.profileId), keys: strings(a.keys) })),
    "login.done": (a, io) => run(io, () => helper.done({ profileId: id(a.profileId), marked: strings(a.marked) })),
  };
}
