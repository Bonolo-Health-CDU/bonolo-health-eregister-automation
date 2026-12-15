import { randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { Fhir, FhirWriter } from "./fhir.ts";
import { DISTRICTS, PICKUP_POINT_SYSTEM, PICKUP_TYPE_SYSTEM, PICKUP_TYPES, recordId } from "./referenceAdmin.ts";

// Pickup points from Collect & Go. The CDU's Odoo already reads Collect & Go's
// location list through the Bonolo Health message bridge (cdu_prescription,
// cdu.collection.point.sync.config); this does the same for the repository,
// so Location/pup-{LocationID} exists for every point the CDU can dispatch to.
//
// The feed owns the name, address lines, postal code, telephone and expiry.
// Administrators own the type and the district: the sync fills them only when
// a record has none, and never reactivates a point an administrator
// deactivated. Nothing is deleted. A LocationID shared by several locations
// is skipped and reported: one id cannot be two pickup points.

export const OPERATOR = "Collect & Go";
/** Shown as the author of the sync's changes in a record's history. */
export const SYNC_ACTOR = "Collect & Go sync";
/** Collect & Go's LocationType: 1 is the CDU itself, 3 a locker site. */
const LOCATION_TYPE_CDU = 1;
const LOCATION_TYPE_LOCKER = 3;
const PICKUP_POINT_CODE = /^[A-Za-z0-9]{1,20}$/;

type Resource = Record<string, any>;

/** One location as the bridge returns it (only the fields used here). */
export interface FeedLocation {
  LocationID?: unknown;
  Name?: unknown;
  LocationType?: unknown;
  Address?: { Line1?: unknown; Line2?: unknown; Line3?: unknown; City?: unknown; PostalCode?: unknown } | null;
  Telephone?: { Number?: unknown } | null;
  ExpiryDate?: unknown;
}

export interface SyncChange {
  code: string;
  name: string;
  changes: string[];
}

export interface SyncPlan {
  fetched: number;
  create: { code: string; resource: Resource; changes: string[] }[];
  update: { code: string; resource: Resource; version: string | null; changes: string[] }[];
  unchanged: number;
  skipped: { code: string; names: string[]; reason: string }[];
  /** Pickup points in the repository that the feed no longer lists: reported, not changed. */
  notInFeed: { code: string; name: string }[];
}

export interface SyncResult {
  trigger: "manual" | "scheduled";
  startedBy: string | null;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  error: string | null;
  fetched: number;
  created: SyncChange[];
  updated: SyncChange[];
  unchanged: number;
  skipped: { code: string; names: string[]; reason: string }[];
  notInFeed: { code: string; name: string }[];
  failed: { code: string; name: string; message: string }[];
}

export interface SyncStatus {
  enabled: boolean;
  running: boolean;
  intervalHours: number;
  last: SyncResult | null;
}

const text = (value: unknown): string | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const cleaned = String(value).trim().replace(/\s+/g, " ");
  return cleaned || null;
};

/** The feed's City is free text ("Mohale`s Hoek", "Mohales' Hoek"): match it to a district, or null. */
export function districtFromCity(city: unknown): string | null {
  const key = (value: string) => value.toLowerCase().replace(/[^a-z]/g, "");
  const wanted = typeof city === "string" ? key(city) : "";
  return wanted ? (DISTRICTS.find((district) => key(district) === wanted) ?? null) : null;
}

const isExpired = (value: unknown, now: Date) => {
  if (typeof value !== "string" || !value) return false;
  const expiry = new Date(value.length === 19 ? `${value}Z` : value);
  return !Number.isNaN(expiry.getTime()) && expiry.getTime() < now.getTime();
};

const pickupTypeOf = (resource: Resource): string | null =>
  (resource.type ?? [])
    .flatMap((type: Resource) => type.coding ?? [])
    .find((coding: Resource) => coding.system === PICKUP_TYPE_SYSTEM)?.code ?? null;

/** The fields the sync compares, in words for the history and the report. */
function summary(resource: Resource) {
  return {
    name: resource.name ?? null,
    address: [...(resource.address?.line ?? []), resource.address?.postalCode].filter(Boolean).join(", ") || null,
    district: resource.address?.district ?? null,
    type: pickupTypeOf(resource),
    operator: resource.managingOrganization?.display ?? null,
    phone: (resource.telecom ?? []).find((item: Resource) => item.system === "phone")?.value ?? null,
    status: resource.status ?? null,
  };
}

function describe(before: Resource | null, after: Resource): string[] {
  if (!before) return ["Created from Collect & Go"];
  const [a, b] = [summary(before), summary(after)];
  return (Object.keys(b) as (keyof typeof b)[])
    .filter((key) => a[key] !== b[key])
    .map((key) => `${key[0].toUpperCase()}${key.slice(1)}: ${a[key] ?? "none"} → ${b[key] ?? "none"}`);
}

/** Filler the feed uses for unknown values: "0000", "00000000". */
const isZeros = (value: string | null) => value !== null && /^0+$/.test(value);
/**
 * An address line given to this many different locations is filler, not an
 * address (Collect & Go gives its locker sites "Maseru Regional Hospital").
 */
const PLACEHOLDER_LINE_USES = 3;

/** The repository record for one feed location, keeping everything the feed doesn't own. */
export function desiredResource(
  location: FeedLocation,
  code: string,
  existing: Resource | null,
  now: Date,
  placeholderLines: ReadonlySet<string> = new Set(),
): Resource {
  const resource: Resource = existing
    ? structuredClone(existing)
    : { resourceType: "Location", id: recordId("pickup-points", code), identifier: [{ system: PICKUP_POINT_SYSTEM, value: code }] };
  delete resource.meta;
  delete resource.text;

  resource.name = text(location.Name);
  const address = location.Address ?? {};
  const lines = [address.Line1, address.Line2, address.Line3]
    .map(text)
    .filter((line): line is string => Boolean(line) && !placeholderLines.has(line!.toLowerCase()));
  const next: Resource = { ...(resource.address ?? {}) };
  if (lines.length) next.line = lines;
  else delete next.line;
  const postalCode = text(address.PostalCode);
  if (postalCode && !isZeros(postalCode)) next.postalCode = postalCode;
  else delete next.postalCode;
  if (!next.district) {
    const district = districtFromCity(address.City);
    if (district) next.district = district;
  }
  next.country = next.country ?? "LS";
  resource.address = next;

  if (!pickupTypeOf(resource) && Number(location.LocationType) === LOCATION_TYPE_LOCKER) {
    const label = PICKUP_TYPES.find((item) => item.code === "e-locker")!.label;
    resource.type = [{ coding: [{ system: PICKUP_TYPE_SYSTEM, code: "e-locker" }], text: label }];
  }
  if (!resource.managingOrganization?.display) resource.managingOrganization = { display: OPERATOR };

  const number = text(location.Telephone?.Number);
  const phone = isZeros(number) ? null : number;
  const others = (resource.telecom ?? []).filter((item: Resource) => item.system !== "phone");
  resource.telecom = phone ? [...others, { system: "phone", value: phone }] : others;
  if (!resource.telecom.length) delete resource.telecom;

  // Expired at Collect & Go: inactive. Otherwise keep what is there, so a point
  // an administrator deactivated stays inactive; a new point starts active.
  if (isExpired(location.ExpiryDate, now)) resource.status = "inactive";
  else resource.status = resource.status ?? "active";
  return resource;
}

/** JSON with sorted keys, without the server-managed meta and narrative, to tell whether anything changed. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([key]) => key !== "meta" && key !== "text");
    return `{${entries.sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

/** What a sync would do: pure, so the rules can be tested without the network. */
export function planPickupSync(feed: FeedLocation[], existing: Resource[], now: Date): SyncPlan {
  const plan: SyncPlan = { fetched: feed.length, create: [], update: [], unchanged: 0, skipped: [], notInFeed: [] };
  const byCode = new Map<string, FeedLocation[]>();
  for (const location of feed) {
    if (Number(location.LocationType) === LOCATION_TYPE_CDU) continue;
    const code = text(location.LocationID) ?? "";
    byCode.set(code, [...(byCode.get(code) ?? []), location]);
  }
  const lineUses = new Map<string, Set<string>>();
  for (const [code, locations] of byCode) {
    for (const location of locations) {
      for (const line of [location.Address?.Line1, location.Address?.Line2, location.Address?.Line3].map(text)) {
        if (line) lineUses.set(line.toLowerCase(), (lineUses.get(line.toLowerCase()) ?? new Set()).add(`${code}|${text(location.Name)}`));
      }
    }
  }
  const placeholderLines = new Set([...lineUses].filter(([, users]) => users.size >= PLACEHOLDER_LINE_USES).map(([line]) => line));
  const stored = new Map<string, Resource>();
  for (const resource of existing) {
    const code = (resource.identifier ?? []).find((item: Resource) => item.system === PICKUP_POINT_SYSTEM)?.value;
    if (code) stored.set(String(code), resource);
  }

  for (const [code, locations] of [...byCode].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))) {
    const names = locations.map((location) => text(location.Name) ?? "(no name)");
    if (!PICKUP_POINT_CODE.test(code)) {
      plan.skipped.push({ code: code || "(none)", names, reason: "LocationID is not a valid pickup point code" });
      continue;
    }
    if (locations.length > 1) {
      plan.skipped.push({ code, names, reason: `LocationID ${code} is shared by ${locations.length} locations` });
      continue;
    }
    const name = text(locations[0].Name);
    if (!name || name.length < 3 || name.length > 100) {
      plan.skipped.push({ code, names, reason: "the name is missing or not 3 to 100 characters" });
      continue;
    }
    const current = stored.get(code) ?? null;
    const resource = desiredResource(locations[0], code, current, now, placeholderLines);
    if (!current) plan.create.push({ code, resource, changes: describe(null, resource) });
    else if (canonical(current) === canonical(resource)) plan.unchanged += 1;
    else plan.update.push({ code, resource, version: current.meta?.versionId ?? null, changes: describe(current, resource) });
  }
  for (const [code, resource] of stored) {
    if (!byCode.has(code)) plan.notInFeed.push({ code, name: String(resource.name ?? resource.id) });
  }
  return plan;
}

// ------------------------------------------------------------- the feed

export interface PickupFeed {
  fetchLocations(): Promise<FeedLocation[]>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Parses JSON that may itself contain JSON strings (the bridge nests its body). */
const expand = (value: unknown): unknown => {
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return expand(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
};

/**
 * The Bonolo Health message bridge, called as the CDU's Odoo calls it: POST a
 * GetLocation request with a new reference, then poll getMessage/{reference}.
 */
export function createCollectGoFeed(config: NonNullable<Config["pickupSync"]>, fetchImpl: typeof fetch = fetch): PickupFeed {
  const call = async (url: string, init?: RequestInit) => {
    const response = await fetchImpl(url, {
      ...init,
      headers: { Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`Collect & Go bridge answered HTTP ${response.status}`);
    return raw ? expand(raw) : {};
  };
  return {
    async fetchLocations() {
      const reference = randomUUID();
      await call(config.url, {
        method: "POST",
        body: JSON.stringify({ Reference: reference, Type: 0, Method: "GetLocation", Body: "{}" }),
      });
      for (let attempt = 1; attempt <= config.pollAttempts; attempt++) {
        await sleep(config.pollIntervalMs);
        const message = (await call(`${config.url}/getMessage/${reference}`)) as Resource;
        const status = Number(message?.statusCode);
        if (status >= 400) {
          // The bridge reports "XML document" errors while it is still working.
          if (/xml document/i.test(String(message.message ?? "")) && attempt < config.pollAttempts) continue;
          throw new Error(`Collect & Go bridge failed: ${message.message ?? status}`);
        }
        const locations = message?.body?.Locations;
        if (Array.isArray(locations)) return locations as FeedLocation[];
      }
      throw new Error(`Collect & Go sent no locations after ${config.pollAttempts} attempts`);
    },
  };
}

// ------------------------------------------------------------- running it

export interface PickupSync {
  status(): SyncStatus;
  /** Starts a sync unless one is running; resolves when it has finished. */
  run(trigger: SyncResult["trigger"], startedBy: string | null): Promise<SyncResult> | null;
}

export function createPickupSync(options: {
  fhir: Fhir;
  writer: FhirWriter | null;
  feed: PickupFeed | null;
  intervalHours: number;
  onChange?: () => void;
  log?: (result: SyncResult) => void;
  now?: () => Date;
}): PickupSync {
  const { fhir, writer, feed, intervalHours, onChange = () => {}, log = () => {}, now = () => new Date() } = options;
  let running: Promise<SyncResult> | null = null;
  let last: SyncResult | null = null;

  const execute = async (trigger: SyncResult["trigger"], startedBy: string | null): Promise<SyncResult> => {
    const startedAt = now().toISOString();
    const actor = startedBy ? `${SYNC_ACTOR}, started by ${startedBy}` : SYNC_ACTOR;
    const result: SyncResult = {
      trigger, startedBy, startedAt, finishedAt: startedAt, ok: false, error: null, fetched: 0,
      created: [], updated: [], unchanged: 0, skipped: [], notInFeed: [], failed: [],
    };
    try {
      const [locations, stored] = await Promise.all([
        feed!.fetchLocations(),
        fhir.searchAll("Location", { identifier: `${PICKUP_POINT_SYSTEM}|`, _count: "500" }, actor, 10),
      ]);
      if (stored.truncated) throw new Error("Too many pickup points to compare safely; nothing was changed.");
      const plan = planPickupSync(locations, stored.resources, now());
      Object.assign(result, { fetched: plan.fetched, unchanged: plan.unchanged, skipped: plan.skipped, notInFeed: plan.notInFeed });
      const writes = [
        ...plan.create.map((item) => ({ ...item, version: null as string | null, list: result.created })),
        ...plan.update.map((item) => ({ ...item, list: result.updated })),
      ];
      for (const item of writes) {
        try {
          const response = await writer!.put(`Location/${item.resource.id}`, item.resource, actor, item.version ?? undefined);
          if (response.status === 200 || response.status === 201) {
            item.list.push({ code: item.code, name: item.resource.name, changes: item.changes });
          } else {
            const issues = ((response.body?.issue ?? []) as Resource[]).map((issue) => issue.diagnostics).filter(Boolean);
            const why = response.status === 412 || response.status === 409 ? "changed by someone else during the sync" : issues.join("; ");
            result.failed.push({ code: item.code, name: item.resource.name, message: `HTTP ${response.status}${why ? `: ${why}` : ""}` });
          }
        } catch (err) {
          result.failed.push({ code: item.code, name: item.resource.name, message: (err as Error).message });
        }
      }
      result.ok = result.failed.length === 0;
      if (result.created.length || result.updated.length) onChange();
    } catch (err) {
      result.error = (err as Error).message;
    }
    result.finishedAt = now().toISOString();
    last = result;
    log(result);
    return result;
  };

  return {
    status: () => ({ enabled: Boolean(feed && writer), running: running !== null, intervalHours, last }),
    run(trigger, startedBy) {
      if (!feed || !writer || running) return null;
      running = execute(trigger, startedBy).finally(() => {
        running = null;
      });
      return running;
    },
  };
}
