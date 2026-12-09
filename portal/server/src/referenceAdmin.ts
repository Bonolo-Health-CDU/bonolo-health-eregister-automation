import { FhirError, type Fhir, type FhirResponse, type FhirWriter } from "./fhir.ts";
import type { OpenHim } from "./openhim.ts";

// Facilities and pickup points: the reference data eRegister's prescriptions
// point to (Organization/{DHIS2 code}, Location/pup-{pickup point code}). Until
// the facility list comes from DHIS2, administrators keep it here.
//
// Records are added and edited, never deleted: prescriptions refer to them.
// A record's code is its id, so it cannot change once created.

export const DHIS2_SYSTEM = "http://fhir.health.gov.ls/sid/dhis2-org-unit";
export const PICKUP_POINT_SYSTEM = "http://fhir.health.gov.ls/sid/pickup-point-code";
export const PICKUP_TYPE_SYSTEM = "http://fhir.health.gov.ls/bonolo-cdu/CodeSystem/pickup-type";
/** The CDU's own Organization (contract 0.4.0): not a facility, not edited here. */
export const CDU_ORGANIZATION_ID = "1-LESOTHO-CDU";

export const DISTRICTS = [
  "Berea",
  "Butha-Buthe",
  "Leribe",
  "Mafeteng",
  "Maseru",
  "Mohale's Hoek",
  "Mokhotlong",
  "Qacha's Nek",
  "Quthing",
  "Thaba-Tseka",
] as const;
export const FACILITY_TYPES = ["Hospital", "Health Centre", "Clinic"] as const;
/** The contract's pickup-type CodeSystem. */
export const PICKUP_TYPES = [
  { code: "e-locker", label: "E-locker" },
  { code: "retail-pharmacy", label: "Retail pharmacy" },
  { code: "outreach-health-post", label: "Outreach / health post" },
] as const;

export const KINDS = ["facilities", "pickup-points"] as const;
export type Kind = (typeof KINDS)[number];

/** A DHIS2 organisation unit code: district letter and four digits, e.g. B2148. */
const FACILITY_CODE = /^[A-Z][0-9]{4}$/;
/** A pickup point's code from its operator, e.g. Collect & Go's 501. */
const PICKUP_POINT_CODE = /^[A-Za-z0-9]{1,20}$/;

const RESOURCE_TYPE: Record<Kind, "Organization" | "Location"> = {
  facilities: "Organization",
  "pickup-points": "Location",
};

export interface ReferenceRecord {
  kind: Kind;
  code: string;
  /** The FHIR record: Organization/{code} or Location/pup-{code}. */
  reference: string;
  name: string;
  /** Facility type text, or the pickup-type code. */
  type: string | null;
  district: string | null;
  /** Who runs a pickup point, e.g. Collect & Go. Facilities: null. */
  operator: string | null;
  active: boolean;
  version: string | null;
  lastUpdated: string | null;
}

export interface ReferenceInput {
  code: string;
  name: string;
  type: string;
  district: string;
  operator: string | null;
  active: boolean;
}

export interface HistoryEntry {
  version: string;
  at: string | null;
  /** The portal user, or the OpenHIM client that made the change; null when unknown. */
  by: string | null;
  changes: string[];
}

export class ReferenceInputError extends Error {}
/** The record exists already, or changed since it was opened. */
export class ReferenceConflict extends Error {}
export class ReferenceNotFound extends Error {}
export class RegistryNotConfigured extends Error {}

type Resource = Record<string, any>;

export const isKind = (value: string): value is Kind => (KINDS as readonly string[]).includes(value);

export const recordId = (kind: Kind, code: string) => (kind === "facilities" ? code : `pup-${code}`);

const identifierValue = (resource: Resource, system: string): string | null =>
  (resource.identifier ?? []).find((item: Resource) => item.system === system && item.value)?.value ?? null;

const firstAddress = (resource: Resource): Resource | null =>
  (Array.isArray(resource.address) ? resource.address[0] : resource.address) ?? null;

export function toRecord(kind: Kind, resource: Resource): ReferenceRecord {
  const facility = kind === "facilities";
  const code =
    identifierValue(resource, facility ? DHIS2_SYSTEM : PICKUP_POINT_SYSTEM) ??
    String(resource.id).replace(/^pup-/, "");
  const pickupType = (resource.type ?? [])
    .flatMap((type: Resource) => type.coding ?? [])
    .find((coding: Resource) => coding.system === PICKUP_TYPE_SYSTEM)?.code;
  return {
    kind,
    code,
    reference: `${resource.resourceType}/${resource.id}`,
    name: String(resource.name ?? resource.id),
    type: facility ? (resource.type?.[0]?.text ?? null) : (pickupType ?? null),
    district: firstAddress(resource)?.district ?? null,
    operator: facility ? null : (resource.managingOrganization?.display ?? null),
    active: facility ? resource.active !== false : resource.status !== "inactive" && resource.status !== "suspended",
    version: resource.meta?.versionId ?? null,
    lastUpdated: resource.meta?.lastUpdated ?? null,
  };
}

/** Checks and tidies what the form sent. creating: the code is required and checked. */
export function parseInput(kind: Kind, body: unknown, creating: boolean): ReferenceInput {
  const input = (body ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string).trim().replace(/\s+/g, " ") : "");
  const facility = kind === "facilities";

  const code = facility ? text("code").toUpperCase() : text("code");
  if (creating) {
    if (facility && !FACILITY_CODE.test(code)) {
      throw new ReferenceInputError("The DHIS2 code is a district letter and four digits, for example B2148.");
    }
    if (!facility && !PICKUP_POINT_CODE.test(code)) {
      throw new ReferenceInputError("The pickup point code is up to 20 letters and digits, for example 501.");
    }
  }
  const name = text("name");
  if (name.length < 3 || name.length > 100) throw new ReferenceInputError("The name must be 3 to 100 characters.");
  const district = text("district");
  if (!(DISTRICTS as readonly string[]).includes(district)) throw new ReferenceInputError("Choose one of the ten districts.");
  const type = text("type");
  const types: readonly string[] = facility ? FACILITY_TYPES : PICKUP_TYPES.map((item) => item.code);
  if (!types.includes(type)) throw new ReferenceInputError(`Choose a ${facility ? "facility" : "pickup point"} type from the list.`);
  const operator = facility ? null : text("operator") || null;
  if (operator && operator.length > 100) throw new ReferenceInputError("The operator name must be at most 100 characters.");
  if (input.active !== undefined && typeof input.active !== "boolean") throw new ReferenceInputError("active must be true or false.");
  return { code, name, type, district, operator, active: input.active !== false };
}

/**
 * The resource to PUT: a new one, or the stored one with only the fields this
 * form owns changed, so anything else on the record is kept.
 */
export function buildResource(kind: Kind, input: ReferenceInput, existing: Resource | null): Resource {
  const facility = kind === "facilities";
  const id = existing?.id ?? recordId(kind, input.code);
  const resource: Resource = existing
    ? structuredClone(existing)
    : {
        resourceType: RESOURCE_TYPE[kind],
        id,
        identifier: [{ system: facility ? DHIS2_SYSTEM : PICKUP_POINT_SYSTEM, value: input.code }],
      };
  delete resource.meta;
  delete resource.text;
  resource.name = input.name;

  if (facility) {
    resource.active = input.active;
    if (resource.type?.[0]?.text !== input.type) resource.type = [{ text: input.type }];
    const addresses: Resource[] = Array.isArray(resource.address) && resource.address.length ? resource.address : [{}];
    addresses[0] = { ...addresses[0], district: input.district, country: addresses[0].country ?? "LS" };
    resource.address = addresses;
  } else {
    resource.status = input.active ? "active" : "inactive";
    const current = toRecord(kind, { ...resource, resourceType: "Location" }).type;
    if (current !== input.type) {
      const label = PICKUP_TYPES.find((item) => item.code === input.type)!.label;
      resource.type = [{ coding: [{ system: PICKUP_TYPE_SYSTEM, code: input.type }], text: label }];
    }
    resource.address = { ...(resource.address ?? {}), district: input.district, country: resource.address?.country ?? "LS" };
    if (input.operator) resource.managingOrganization = { ...(resource.managingOrganization ?? {}), display: input.operator };
    else delete resource.managingOrganization;
  }
  return resource;
}

const FIELD_LABELS: [keyof ReferenceRecord, string][] = [
  ["name", "Name"],
  ["type", "Type"],
  ["district", "District"],
  ["operator", "Operator"],
  ["active", "Status"],
];

const show = (key: keyof ReferenceRecord, value: unknown) =>
  key === "active" ? (value ? "active" : "inactive") : value === null || value === undefined ? "none" : String(value);

/** What changed from one version to the next, in words. */
export function describeChanges(previous: ReferenceRecord | null, current: ReferenceRecord): string[] {
  if (!previous) return ["Created"];
  return FIELD_LABELS.filter(([key]) => previous[key] !== current[key]).map(
    ([key, label]) => `${label}: ${show(key, previous[key])} → ${show(key, current[key])}`,
  );
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface ReferenceAdmin {
  readonly editable: boolean;
  list(portalUser: string): Promise<{ facilities: ReferenceRecord[]; pickupPoints: ReferenceRecord[] }>;
  create(kind: Kind, input: ReferenceInput, portalUser: string): Promise<ReferenceRecord>;
  update(kind: Kind, code: string, input: ReferenceInput, version: string, portalUser: string): Promise<ReferenceRecord>;
  history(kind: Kind, code: string, portalUser: string): Promise<HistoryEntry[]>;
}

export function createReferenceAdmin(
  fhir: Fhir,
  writer: FhirWriter | null,
  openhim: OpenHim | null,
  onChange: () => void = () => {},
): ReferenceAdmin {
  const read = async (kind: Kind, code: string, portalUser: string): Promise<Resource | null> => {
    const response = await fhir.get(`${RESOURCE_TYPE[kind]}/${recordId(kind, code)}`, {}, portalUser);
    if (response.status === 404 || response.status === 410) return null;
    if (response.status !== 200) throw new FhirError(response.status, `reading ${kind} ${code} answered HTTP ${response.status}`);
    return response.body;
  };

  const write = async (kind: Kind, resource: Resource, portalUser: string, ifMatch?: string) => {
    if (!writer) throw new RegistryNotConfigured("Editing reference data is not configured on this server.");
    const response: FhirResponse = await writer.put(`${RESOURCE_TYPE[kind]}/${resource.id}`, resource, portalUser, ifMatch);
    if (response.status === 200 || response.status === 201) {
      onChange();
      return toRecord(kind, response.body);
    }
    if (response.status === 409 || response.status === 412) {
      throw new ReferenceConflict("Someone else changed this record since you opened it. Reload and try again.");
    }
    if (response.status === 400 || response.status === 422) {
      const issues = ((response.body.issue ?? []) as Resource[]).map((issue) => issue.diagnostics).filter(Boolean);
      throw new ReferenceInputError(`The repository refused the record: ${issues.join("; ") || `HTTP ${response.status}`}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new FhirError(response.status, `OpenHIM refused the portal's registry client (HTTP ${response.status})`);
    }
    throw new FhirError(response.status, `saving ${kind} answered HTTP ${response.status}`);
  };

  return {
    editable: writer !== null,

    async list(portalUser) {
      const [organizations, locations] = await Promise.all([
        fhir.searchAll("Organization", { identifier: `${DHIS2_SYSTEM}|`, _count: "500" }, portalUser, 10),
        fhir.searchAll("Location", { identifier: `${PICKUP_POINT_SYSTEM}|`, _count: "500" }, portalUser, 10),
      ]);
      const byName = (a: ReferenceRecord, b: ReferenceRecord) => a.name.localeCompare(b.name);
      return {
        facilities: organizations.resources
          .filter((resource) => resource.id !== CDU_ORGANIZATION_ID)
          .map((resource) => toRecord("facilities", resource))
          .sort(byName),
        pickupPoints: locations.resources.map((resource) => toRecord("pickup-points", resource)).sort(byName),
      };
    },

    async create(kind, input, portalUser) {
      if (!writer) throw new RegistryNotConfigured("Editing reference data is not configured on this server.");
      if (kind === "facilities" && input.code === CDU_ORGANIZATION_ID) throw new ReferenceConflict("That is the CDU's own record.");
      if (await read(kind, input.code, portalUser)) {
        throw new ReferenceConflict(`${recordId(kind, input.code)} already exists. Edit it instead.`);
      }
      return write(kind, buildResource(kind, input, null), portalUser);
    },

    async update(kind, code, input, version, portalUser) {
      if (kind === "facilities" && code === CDU_ORGANIZATION_ID) throw new ReferenceConflict("The CDU's own record is not edited here.");
      const existing = await read(kind, code, portalUser);
      if (!existing) throw new ReferenceNotFound(`${recordId(kind, code)} does not exist.`);
      if (existing.meta?.versionId && existing.meta.versionId !== version) {
        throw new ReferenceConflict("Someone else changed this record since you opened it. Reload and try again.");
      }
      return write(kind, buildResource(kind, { ...input, code }, existing), portalUser, version);
    },

    async history(kind, code, portalUser) {
      const type = RESOURCE_TYPE[kind];
      const id = recordId(kind, code);
      const response = await fhir.get(`${type}/${id}/_history`, { _count: "100" }, portalUser);
      if (response.status === 404 || response.status === 410) throw new ReferenceNotFound(`${id} does not exist.`);
      if (response.status !== 200) throw new FhirError(response.status, `history of ${id} answered HTTP ${response.status}`);
      const versions = ((response.body.entry ?? []) as Resource[])
        .map((entry) => entry.resource)
        .filter((resource): resource is Resource => Boolean(resource?.meta?.versionId))
        .sort((a, b) => Number(a.meta.versionId) - Number(b.meta.versionId));

      // Who: the OpenHIM transaction that wrote each version. The portal's
      // writes carry the person's username; others show the client's name.
      const authors = new Map<string, string>();
      if (openhim) {
        try {
          const [transactions, clients] = await Promise.all([
            openhim.transactions(
              { "request.path": `^/fhir/${type}/${escapeRegex(id)}$`, "request.method": { $in: ["PUT", "POST"] } },
              100,
              "full",
            ),
            openhim.clients(),
          ]);
          for (const transaction of transactions) {
            let body: Resource;
            try {
              body = JSON.parse(transaction.response?.body ?? "");
            } catch {
              continue;
            }
            const versionId = body?.meta?.versionId;
            if (!versionId || authors.has(versionId)) continue;
            const person = transaction.request.headers?.["x-portal-user"];
            const client = transaction.clientID ? clients.get(transaction.clientID) : undefined;
            authors.set(versionId, person ? `${person} (portal)` : (client?.name ?? client?.clientID ?? "unknown client"));
          }
        } catch {
          // The history still shows what changed; only "by" is missing.
        }
      }

      let previous: ReferenceRecord | null = null;
      const entries: HistoryEntry[] = [];
      for (const resource of versions) {
        const current = toRecord(kind, resource);
        entries.push({
          version: resource.meta.versionId,
          at: resource.meta.lastUpdated ?? null,
          by: authors.get(resource.meta.versionId) ?? null,
          changes: describeChanges(previous, current),
        });
        previous = current;
      }
      return entries.reverse();
    },
  };
}
