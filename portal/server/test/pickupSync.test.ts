import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.ts";
import type { FhirResponse, FhirWriter } from "../src/fhir.ts";
import {
  createCollectGoFeed,
  createPickupSync,
  districtFromCity,
  planPickupSync,
  SYNC_ACTOR,
  type FeedLocation,
  type PickupFeed,
} from "../src/pickupSync.ts";
import { PICKUP_POINT_SYSTEM, PICKUP_TYPE_SYSTEM } from "../src/referenceAdmin.ts";
import { fakeFhir, fakeOidc, sessionCookie, testConfig } from "./helpers.ts";

const now = new Date("2026-12-15T10:00:00Z");

// Shaped like the bridge's GetLocation answer (15 December 2026).
const feed: FeedLocation[] = [
  { LocationID: 1, Name: "Lesotho CDU", LocationType: 1, Address: { City: "Maseru" } },
  { LocationID: 501, Name: "Maseru Mall Collect&Go", LocationType: 3, ExpiryDate: "2099-12-31T00:00:00", Address: { Line1: "Maseru Mall, Pioneer Road", City: "Maseru", PostalCode: "100" } },
  { LocationID: 612, Name: "Mafeteng Hospital Collect&go", LocationType: 3, ExpiryDate: "2028-06-25T00:00:00", Address: { City: "Maseru" } },
  { LocationID: 706, Name: "Holy Cross Collect&go", LocationType: 3, ExpiryDate: "2025-01-01T00:00:00", Address: { City: "Mohale's Hoek" } },
  { LocationID: 706, Name: "Holy Cross eLocker", LocationType: 3, Address: { City: "Maseru" } },
  { LocationID: 711, Name: "Bophelong  Pharmacy PUP", LocationType: 2, Address: { City: "Mohale`s Hoek", Line1: "Main Road" }, Telephone: { Number: "22785000" } },
  { LocationID: 500, Name: "Pioneer Mall Collect&go", LocationType: 3, Address: { City: "Pretoria" } },
  { LocationID: 728, Name: "Elia Health Post", LocationType: 2, ExpiryDate: "2026-01-31T00:00:00", Address: { City: "Maseru" } },
];

const stored = (id: string, extra: Record<string, unknown> = {}) => ({
  resourceType: "Location",
  id: `pup-${id}`,
  meta: { versionId: "3", lastUpdated: "2026-12-01T08:00:00Z" },
  identifier: [{ system: PICKUP_POINT_SYSTEM, value: id }],
  ...extra,
});
// pup-612: an administrator corrected the district (the feed says Maseru),
// set the type and deactivated it.
const mafeteng = stored("612", {
  status: "inactive",
  name: "Mafeteng Hospital Collect&go",
  type: [{ coding: [{ system: PICKUP_TYPE_SYSTEM, code: "retail-pharmacy" }], text: "Retail pharmacy" }],
  address: { district: "Mafeteng", country: "LS" },
  managingOrganization: { display: "Collect & Go" },
});
const gone = stored("999", { status: "active", name: "Closed Pharmacy PUP" });

test("districtFromCity matches the feed's spellings and nothing else", () => {
  assert.equal(districtFromCity("Maseru"), "Maseru");
  assert.equal(districtFromCity("Mohale`s Hoek"), "Mohale's Hoek");
  assert.equal(districtFromCity("Mohales' Hoek"), "Mohale's Hoek");
  assert.equal(districtFromCity("Pretoria"), null);
  assert.equal(districtFromCity(null), null);
});

test("plan: creates, keeps administrators' choices, skips shared ids, reports what is missing", () => {
  const plan = planPickupSync(feed, [mafeteng, gone], now);
  const created = Object.fromEntries(plan.create.map((item) => [item.code, item.resource]));

  assert.equal(plan.fetched, 8);
  assert.deepEqual(Object.keys(created).sort(), ["500", "501", "711", "728"]);
  assert.ok(!("1" in created), "the CDU itself is not a pickup point");

  // A locker site: e-locker, district from the city, Collect & Go as operator.
  assert.equal(created["501"].id, "pup-501");
  assert.deepEqual(created["501"].identifier, [{ system: PICKUP_POINT_SYSTEM, value: "501" }]);
  assert.equal(created["501"].type[0].coding[0].code, "e-locker");
  assert.deepEqual(created["501"].address, { line: ["Maseru Mall, Pioneer Road"], postalCode: "100", district: "Maseru", country: "LS" });
  assert.equal(created["501"].managingOrganization.display, "Collect & Go");
  assert.equal(created["501"].status, "active");
  // A pharmacy (type 2): no type; name tidied; phone kept.
  assert.equal(created["711"].type, undefined);
  assert.equal(created["711"].name, "Bophelong Pharmacy PUP");
  assert.equal(created["711"].address.district, "Mohale's Hoek");
  assert.deepEqual(created["711"].telecom, [{ system: "phone", value: "22785000" }]);
  // A city that is no district: no district.
  assert.equal(created["500"].address.district, undefined);
  // Expired at Collect & Go: created inactive.
  assert.equal(created["728"].status, "inactive");

  // The administrator's type, district and deactivation stand.
  assert.equal(plan.update.length, 0);
  assert.equal(plan.unchanged, 1);

  assert.deepEqual(plan.skipped, [
    { code: "706", names: ["Holy Cross Collect&go", "Holy Cross eLocker"], reason: "LocationID 706 is shared by 2 locations" },
  ]);
  assert.deepEqual(plan.notInFeed, [{ code: "999", name: "Closed Pharmacy PUP" }]);
});

test("plan: a feed change updates the record and says what changed; a second run changes nothing", () => {
  const first = planPickupSync(feed, [mafeteng], now);
  const afterFirst = [mafeteng, ...first.create.map((item) => ({ ...item.resource, meta: { versionId: "1" } }))];
  assert.equal(planPickupSync(feed, afterFirst, now).create.length + planPickupSync(feed, afterFirst, now).update.length, 0);

  const renamed = feed.map((location) =>
    location.LocationID === 501 ? { ...location, Name: "Maseru Mall eLocker", Telephone: { Number: "58000000" } } : location,
  );
  const plan = planPickupSync(renamed, afterFirst, now);
  assert.equal(plan.update.length, 1);
  assert.equal(plan.update[0].code, "501");
  assert.equal(plan.update[0].version, "1");
  assert.deepEqual(plan.update[0].changes, ["Name: Maseru Mall Collect&Go → Maseru Mall eLocker", "Phone: none → 58000000"]);
});

test("plan: the feed's filler (shared address lines, all-zero postal codes and phones) is not written", () => {
  const filler = { Line1: "Maseru Regional Hospital", City: "Maseru", PostalCode: "0000" };
  const lockers: FeedLocation[] = ["801", "802", "803"].map((id) => ({
    LocationID: id, Name: `Locker ${id}`, LocationType: 3, Address: filler, Telephone: { Number: "00000000" },
  }));
  const pharmacy: FeedLocation = { LocationID: 804, Name: "Real Pharmacy PUP", LocationType: 2, Address: { Line1: "Kingsway", PostalCode: "100", City: "Maseru" }, Telephone: { Number: "22311111" } };
  const plan = planPickupSync([...lockers, pharmacy], [], now);
  const byCode = Object.fromEntries(plan.create.map((item) => [item.code, item.resource]));
  assert.deepEqual(byCode["801"].address, { district: "Maseru", country: "LS" });
  assert.equal(byCode["801"].telecom, undefined);
  assert.deepEqual(byCode["804"].address, { line: ["Kingsway"], postalCode: "100", district: "Maseru", country: "LS" });
  assert.deepEqual(byCode["804"].telecom, [{ system: "phone", value: "22311111" }]);
});

test("plan: expiry deactivates an existing point; the sync never reactivates one", () => {
  const active = stored("501", { status: "active", name: "Maseru Mall Collect&Go" });
  const expired = planPickupSync([{ ...feed[1], ExpiryDate: "2026-12-01T00:00:00" }], [active], now);
  assert.equal(expired.update[0].resource.status, "inactive");
  const deactivated = stored("501", { status: "inactive", name: "Maseru Mall Collect&Go" });
  assert.equal(planPickupSync([feed[1]], [deactivated], now).update[0].resource.status, "inactive");
});

// ------------------------------------------------------------- running a sync
function fakeWriter(answer: (path: string) => FhirResponse = () => ({ status: 201, elapsedMs: 1, body: {} })) {
  const calls: { path: string; resource: Record<string, any>; user: string; ifMatch?: string }[] = [];
  const writer: FhirWriter = {
    async put(path, resource, user, ifMatch) {
      calls.push({ path, resource: resource as Record<string, any>, user, ifMatch });
      return answer(path);
    },
  };
  return { writer, calls };
}
const fixedFeed = (locations: FeedLocation[]): PickupFeed => ({ fetchLocations: async () => locations });
const locations = (resources: Record<string, unknown>[]) =>
  fakeFhir({}, { Location: { resources, truncated: false } }).fhir;

test("sync: writes what the plan says, as the sync, and reports failures without stopping", async () => {
  const { writer, calls } = fakeWriter((path) =>
    path === "Location/pup-711" ? { status: 422, elapsedMs: 1, body: { issue: [{ diagnostics: "bad phone" }] } } : { status: 201, elapsedMs: 1, body: {} },
  );
  let changed = 0;
  const sync = createPickupSync({ fhir: locations([mafeteng]), writer, feed: fixedFeed(feed), intervalHours: 24, onChange: () => changed++, now: () => now });
  const result = await sync.run("manual", "repo.admin")!;

  assert.deepEqual(calls.map((call) => call.path).sort(), ["Location/pup-500", "Location/pup-501", "Location/pup-711", "Location/pup-728"]);
  assert.ok(calls.every((call) => call.user === `${SYNC_ACTOR}, started by repo.admin` && call.ifMatch === undefined));
  assert.deepEqual(result.created.map((item) => item.code), ["500", "501", "728"]);
  assert.deepEqual(result.failed, [{ code: "711", name: "Bophelong Pharmacy PUP", message: "HTTP 422: bad phone" }]);
  assert.equal(result.ok, false);
  assert.equal(result.unchanged, 1);
  assert.equal(changed, 1);
  assert.deepEqual(sync.status().last, result);
});

test("sync: an update is pinned to the version it compared", async () => {
  const { writer, calls } = fakeWriter(() => ({ status: 200, elapsedMs: 1, body: {} }));
  const old = stored("501", { status: "active", name: "Old name", address: { district: "Maseru", country: "LS" } });
  const sync = createPickupSync({ fhir: locations([old]), writer, feed: fixedFeed([feed[1]]), intervalHours: 0, now: () => now });
  const result = await sync.run("scheduled", null)!;
  assert.equal(calls[0].ifMatch, "3");
  assert.equal(calls[0].user, SYNC_ACTOR);
  assert.equal(result.updated[0].code, "501");
});

test("sync: one at a time; a feed failure changes nothing", async () => {
  let release!: () => void;
  const slow: PickupFeed = { fetchLocations: () => new Promise((resolve) => (release = () => resolve([]))) };
  const { writer, calls } = fakeWriter();
  const sync = createPickupSync({ fhir: locations([]), writer, feed: slow, intervalHours: 24, now: () => now });
  const running = sync.run("manual", "a")!;
  assert.equal(sync.status().running, true);
  assert.equal(sync.run("manual", "b"), null);
  release();
  await running;
  assert.equal(sync.status().running, false);

  const broken = createPickupSync({
    fhir: locations([]),
    writer,
    feed: { fetchLocations: async () => Promise.reject(new Error("Collect & Go bridge answered HTTP 502")) },
    intervalHours: 24,
  });
  const result = await broken.run("scheduled", null)!;
  assert.equal(result.ok, false);
  assert.equal(result.error, "Collect & Go bridge answered HTTP 502");
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------- the bridge
test("feed: posts GetLocation, polls getMessage until the locations arrive", async () => {
  const requests: { url: string; method: string; body?: string }[] = [];
  let polls = 0;
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
    if (init?.method === "POST") return new Response(JSON.stringify({ message: null, statusCode: 200 }));
    polls += 1;
    if (polls === 1) return new Response(JSON.stringify({ statusCode: 500, message: "There is an error in XML document (1, 1)." }));
    if (polls === 2) return new Response("");
    return new Response(JSON.stringify({ reference: "x", method: "GetLocation", body: JSON.stringify({ Locations: [feed[1]] }) }));
  }) as typeof fetch;
  const bridge = createCollectGoFeed(
    { url: "https://bridge.test/api/Ministry%20of%20Health", intervalHours: 24, pollAttempts: 5, pollIntervalMs: 1, timeoutMs: 1000 },
    fakeFetch,
  );
  const result = await bridge.fetchLocations();
  assert.deepEqual(result, [feed[1]]);
  const post = JSON.parse(requests[0].body!);
  assert.equal(requests[0].url, "https://bridge.test/api/Ministry%20of%20Health");
  assert.deepEqual({ Type: post.Type, Method: post.Method, Body: post.Body }, { Type: 0, Method: "GetLocation", Body: "{}" });
  assert.equal(requests[1].url, `https://bridge.test/api/Ministry%20of%20Health/getMessage/${post.Reference}`);
  assert.equal(requests.length, 4);
});

test("feed: gives up after the poll attempts, and on a bridge error", async () => {
  const config = { url: "https://bridge.test/x", intervalHours: 24, pollAttempts: 2, pollIntervalMs: 1, timeoutMs: 1000 };
  const empty = createCollectGoFeed(config, (async () => new Response("{}")) as unknown as typeof fetch);
  await assert.rejects(empty.fetchLocations(), /no locations after 2 attempts/);
  const failing = createCollectGoFeed(config, (async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? new Response("{}") : new Response(JSON.stringify({ statusCode: 401, message: "Unauthorised" }))) as unknown as typeof fetch);
  await assert.rejects(failing.fetchLocations(), /bridge failed: Unauthorised/);
});

// ------------------------------------------------------------- the routes
function app(feedImpl: PickupFeed | null, writer: FhirWriter | null) {
  const { fhir } = fakeFhir({}, { Organization: { resources: [], truncated: false }, Location: { resources: [], truncated: false } });
  return buildApp({ config: testConfig, oidc: fakeOidc(), fhir, fhirWriter: writer, pickupFeed: feedImpl, openhim: null, users: null, logger: false });
}
const as = (instance: ReturnType<typeof buildApp>, roles: string[]) => sessionCookie(instance, { sub: roles[0], preferred_username: roles[0], roles });

test("routes: administrators start a sync and see its result; others may not", async () => {
  const instance = app(fixedFeed([feed[1]]), fakeWriter().writer);
  const admin = await as(instance, ["repo-admin"]);
  const support = await as(instance, ["support"]);

  assert.equal((await instance.inject({ url: "/api/reference-data/pickup-sync", headers: { cookie: support } })).statusCode, 403);
  const started = await instance.inject({ method: "POST", url: "/api/reference-data/pickup-sync", headers: { cookie: admin, "x-portal-request": "1" } });
  assert.equal(started.statusCode, 202);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const status = (await instance.inject({ url: "/api/reference-data/pickup-sync", headers: { cookie: admin } })).json();
  assert.equal(status.enabled, true);
  assert.equal(status.running, false);
  assert.equal(status.last.startedBy, "repo-admin");
  assert.deepEqual(status.last.created.map((item: { code: string }) => item.code), ["501"]);
  const lists = (await instance.inject({ url: "/api/reference-data", headers: { cookie: admin } })).json();
  assert.equal(lists.pickupSync, true);
});

test("routes: without the bridge or the registry client there is no sync", async () => {
  for (const instance of [app(null, fakeWriter().writer), app(fixedFeed([]), null)]) {
    const admin = await as(instance, ["repo-admin"]);
    const response = await instance.inject({ method: "POST", url: "/api/reference-data/pickup-sync", headers: { cookie: admin, "x-portal-request": "1" } });
    assert.equal(response.statusCode, 503);
    assert.equal((await instance.inject({ url: "/api/reference-data", headers: { cookie: admin } })).json().pickupSync, false);
  }
});
