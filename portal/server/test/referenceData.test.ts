import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.ts";
import type { FhirResponse, FhirWriter } from "../src/fhir.ts";
import type { OpenHim } from "../src/openhim.ts";
import {
  buildResource,
  DHIS2_SYSTEM,
  parseInput,
  PICKUP_POINT_SYSTEM,
  PICKUP_TYPE_SYSTEM,
  ReferenceInputError,
} from "../src/referenceAdmin.ts";
import { fakeFhir, fakeOidc, ok, sessionCookie, testConfig } from "./helpers.ts";

const leseli = {
  resourceType: "Organization",
  id: "B2148",
  meta: { versionId: "2", lastUpdated: "2026-11-24T10:00:00Z" },
  identifier: [{ system: DHIS2_SYSTEM, value: "B2148" }],
  active: true,
  type: [{ text: "Clinic" }],
  name: "Leseli Medi Clinic",
  telecom: [{ system: "phone", value: "+26622000000" }],
  address: [{ city: "Butha-Buthe", district: "Butha-Buthe", country: "LS" }],
};
const cdu = {
  resourceType: "Organization",
  id: "1-LESOTHO-CDU",
  identifier: [{ system: DHIS2_SYSTEM, value: "1-LESOTHO-CDU" }],
  name: "Lesotho CDU",
};
const maseruMall = {
  resourceType: "Location",
  id: "pup-501",
  meta: { versionId: "1", lastUpdated: "2026-11-20T10:00:00Z" },
  identifier: [{ system: PICKUP_POINT_SYSTEM, value: "501" }],
  status: "active",
  name: "Maseru Mall Collect&Go",
  type: [{ coding: [{ system: PICKUP_TYPE_SYSTEM, code: "e-locker" }], text: "E-locker" }],
  address: { district: "Maseru", country: "LS" },
  managingOrganization: { display: "Collect & Go" },
};
const notFound: FhirResponse = { status: 404, elapsedMs: 1, body: { resourceType: "OperationOutcome" } };

function fakeWriter(answer: (path: string, resource: Record<string, unknown>) => FhirResponse) {
  const calls: { path: string; resource: Record<string, any>; user: string; ifMatch?: string }[] = [];
  const writer: FhirWriter = {
    async put(path, resource, user, ifMatch) {
      calls.push({ path, resource: resource as Record<string, any>, user, ifMatch });
      return answer(path, resource);
    },
  };
  return { writer, calls };
}
const saved = (resource: Record<string, unknown>, version = "1"): FhirResponse =>
  ({ status: version === "1" ? 201 : 200, elapsedMs: 1, body: { ...resource, meta: { versionId: version, lastUpdated: "2026-12-09T08:00:00Z" } } });

function app(writer: FhirWriter | null, responses: Record<string, FhirResponse> = {}, openhim: OpenHim | null = null) {
  const { fhir, calls } = fakeFhir(
    responses,
    {
      Organization: { resources: [leseli, cdu], truncated: false },
      Location: { resources: [maseruMall], truncated: false },
    },
  );
  return { instance: buildApp({ config: testConfig, oidc: fakeOidc(), fhir, fhirWriter: writer, openhim, users: null, logger: false }), calls };
}
const admin = (instance: ReturnType<typeof buildApp>) =>
  sessionCookie(instance, { sub: "a", preferred_username: "repo.admin", roles: ["repo-admin"] });
const send = (method: "POST" | "PUT", url: string, cookie: string, payload: unknown) => ({
  method,
  url,
  payload: payload as Record<string, unknown>,
  headers: { cookie, "x-portal-request": "1" },
});

// ------------------------------------------------------------- the form
test("input: codes, districts and types are checked", () => {
  const facility = { code: " a5021 ", name: "Likotsi  Filter Clinic", type: "Clinic", district: "Maseru" };
  assert.deepEqual(parseInput("facilities", facility, true), {
    code: "A5021",
    name: "Likotsi Filter Clinic",
    type: "Clinic",
    district: "Maseru",
    operator: null,
    active: true,
  });
  const refused = (kind: "facilities" | "pickup-points", changes: Record<string, unknown>) =>
    assert.throws(() => parseInput(kind, { ...facility, ...changes }, true), ReferenceInputError);
  refused("facilities", { code: "A502" });
  refused("facilities", { code: "1-LESOTHO-CDU" });
  refused("facilities", { district: "Maseru District" });
  refused("facilities", { type: "Pharmacy" });
  refused("facilities", { name: "AB" });
  refused("pickup-points", { code: "pup 501", type: "e-locker" });
  refused("pickup-points", { code: "501", type: "Clinic" });
  // Editing: the code comes from the record, not the form.
  assert.equal(parseInput("facilities", { ...facility, code: "" }, false).code, "");
});

test("a new facility has the same shape as the Postman reference data", () => {
  const input = parseInput("facilities", { code: "E1011", name: "Mafeteng Hospital", type: "Hospital", district: "Mafeteng" }, true);
  assert.deepEqual(buildResource("facilities", input, null), {
    resourceType: "Organization",
    id: "E1011",
    identifier: [{ system: DHIS2_SYSTEM, value: "E1011" }],
    name: "Mafeteng Hospital",
    active: true,
    type: [{ text: "Hospital" }],
    address: [{ district: "Mafeteng", country: "LS" }],
  });
  const pickup = parseInput("pickup-points", { code: "612", name: "Mafeteng Hospital Collect&go", type: "e-locker", district: "Mafeteng", operator: "Collect & Go" }, true);
  assert.deepEqual(buildResource("pickup-points", pickup, null), {
    resourceType: "Location",
    id: "pup-612",
    identifier: [{ system: PICKUP_POINT_SYSTEM, value: "612" }],
    name: "Mafeteng Hospital Collect&go",
    status: "active",
    type: [{ coding: [{ system: PICKUP_TYPE_SYSTEM, code: "e-locker" }], text: "E-locker" }],
    address: { district: "Mafeteng", country: "LS" },
    managingOrganization: { display: "Collect & Go" },
  });
});

test("an edit changes only the form's fields and keeps the rest of the record", () => {
  const input = parseInput("facilities", { name: "Leseli Medi Clinic", type: "Clinic", district: "Leribe", active: false }, false);
  const edited = buildResource("facilities", input, leseli);
  assert.equal(edited.active, false);
  assert.deepEqual(edited.address, [{ city: "Butha-Buthe", district: "Leribe", country: "LS" }]);
  assert.deepEqual(edited.telecom, leseli.telecom);
  assert.deepEqual(edited.type, leseli.type);
  assert.equal(edited.meta, undefined);
  assert.equal(leseli.address[0].district, "Butha-Buthe", "the stored copy is not modified");
});

// ----------------------------------------------------------------- the API
test("only administrators reach reference data", async () => {
  const { instance } = app(null);
  const cookie = await sessionCookie(instance, { sub: "s", preferred_username: "support.clerk", roles: ["support"] });
  const response = await instance.inject({ url: "/api/reference-data", headers: { cookie } });
  assert.equal(response.statusCode, 403);
});

test("the list shows facilities and pickup points, not the CDU itself", async () => {
  const { instance, calls } = app(null);
  const cookie = await admin(instance);
  const body = (await instance.inject({ url: "/api/reference-data", headers: { cookie } })).json();
  assert.equal(body.editable, false);
  assert.deepEqual(body.facilities.map((item: { code: string }) => item.code), ["B2148"]);
  assert.deepEqual(body.pickupPoints[0], {
    kind: "pickup-points",
    code: "501",
    reference: "Location/pup-501",
    name: "Maseru Mall Collect&Go",
    type: "e-locker",
    district: "Maseru",
    operator: "Collect & Go",
    active: true,
    version: "1",
    lastUpdated: "2026-11-20T10:00:00Z",
  });
  assert.equal(body.districts.length, 10);
  assert.deepEqual(calls.find((call) => call.path === "Organization")!.params.identifier, `${DHIS2_SYSTEM}|`);
});

test("adding a facility writes it as the signed-in administrator", async () => {
  const { writer, calls } = fakeWriter((_path, resource) => saved(resource));
  const { instance } = app(writer, { "Organization/A5021": notFound });
  const cookie = await admin(instance);
  const response = await instance.inject(
    send("POST", "/api/reference-data/facilities", cookie, { code: "A5021", name: "Likotsi Filter Clinic", type: "Clinic", district: "Maseru" }),
  );
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().reference, "Organization/A5021");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "Organization/A5021");
  assert.equal(calls[0].user, "repo.admin");
  assert.equal(calls[0].ifMatch, undefined);
});

test("a code that exists already is not overwritten", async () => {
  const { writer, calls } = fakeWriter((_path, resource) => saved(resource));
  const { instance } = app(writer, { "Organization/B2148": ok(leseli) });
  const cookie = await admin(instance);
  const response = await instance.inject(
    send("POST", "/api/reference-data/facilities", cookie, { code: "B2148", name: "Another clinic", type: "Clinic", district: "Maseru" }),
  );
  assert.equal(response.statusCode, 409);
  assert.equal(calls.length, 0);
});

test("an edit is based on the version the administrator saw", async () => {
  const { writer, calls } = fakeWriter((_path, resource) => saved(resource, "3"));
  const { instance } = app(writer, { "Organization/B2148": ok(leseli) });
  const cookie = await admin(instance);
  const form = { name: "Leseli Medi Clinic", type: "Clinic", district: "Butha-Buthe", active: false };

  const stale = await instance.inject(send("PUT", "/api/reference-data/facilities/B2148", cookie, { ...form, version: "1" }));
  assert.equal(stale.statusCode, 409);
  assert.equal(calls.length, 0);

  const response = await instance.inject(send("PUT", "/api/reference-data/facilities/B2148", cookie, { ...form, version: "2" }));
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().active, false);
  assert.equal(calls[0].ifMatch, "2");
  assert.equal(calls[0].resource.identifier[0].value, "B2148");
});

test("a change made in between is reported, not overwritten", async () => {
  const { writer } = fakeWriter(() => ({ status: 412, elapsedMs: 1, body: {} }));
  const { instance } = app(writer, { "Location/pup-501": ok(maseruMall) });
  const cookie = await admin(instance);
  const response = await instance.inject(
    send("PUT", "/api/reference-data/pickup-points/501", cookie, {
      name: "Maseru Mall Collect&Go",
      type: "e-locker",
      district: "Maseru",
      operator: "Collect & Go",
      version: "1",
    }),
  );
  assert.equal(response.statusCode, 409);
});

test("without the registry client, reference data is read-only", async () => {
  const { instance } = app(null, { "Organization/A5021": notFound });
  const cookie = await admin(instance);
  const response = await instance.inject(
    send("POST", "/api/reference-data/facilities", cookie, { code: "A5021", name: "Likotsi Filter Clinic", type: "Clinic", district: "Maseru" }),
  );
  assert.equal(response.statusCode, 503);
});

test("the CDU's own record is not edited here", async () => {
  const { writer, calls } = fakeWriter((_path, resource) => saved(resource));
  const { instance } = app(writer);
  const cookie = await admin(instance);
  const response = await instance.inject(
    send("PUT", "/api/reference-data/facilities/1-LESOTHO-CDU", cookie, { name: "Lesotho CDU", type: "Clinic", district: "Maseru", version: "1" }),
  );
  assert.equal(response.statusCode, 409);
  assert.equal(calls.length, 0);
});

test("history: what changed, when, and who changed it", async () => {
  const v1 = { ...leseli, meta: { versionId: "1", lastUpdated: "2026-11-23T10:00:00Z" }, address: [{ country: "LS" }] };
  const openhim = {
    async transactions() {
      return [
        {
          _id: "t2",
          status: "Successful",
          clientID: "c-portal-registry",
          request: { method: "PUT", path: "/fhir/Organization/B2148", timestamp: "2026-11-24T10:00:00Z", headers: { "x-portal-user": "repo.admin" } },
          response: { status: 200, body: JSON.stringify({ meta: { versionId: "2" } }) },
        },
        {
          _id: "t1",
          status: "Successful",
          clientID: "c-registry",
          request: { method: "PUT", path: "/fhir/Organization/B2148", timestamp: "2026-11-23T10:00:00Z" },
          response: { status: 201, body: JSON.stringify({ meta: { versionId: "1" } }) },
        },
      ];
    },
    async clients() {
      return new Map([["c-registry", { _id: "c-registry", clientID: "registry-admin", name: "Registry services - reference data admin", roles: ["registry"] }]]);
    },
  } as unknown as OpenHim;
  const { instance } = app(null, { "Organization/B2148/_history": ok({ entry: [{ resource: leseli }, { resource: v1 }] }) }, openhim);
  const cookie = await admin(instance);
  const body = (await instance.inject({ url: "/api/reference-data/facilities/B2148/history", headers: { cookie } })).json();
  assert.deepEqual(body.items, [
    { version: "2", at: "2026-11-24T10:00:00Z", by: "repo.admin (portal)", changes: ["District: none → Butha-Buthe"] },
    { version: "1", at: "2026-11-23T10:00:00Z", by: "Registry services - reference data admin", changes: ["Created"] },
  ]);
});
