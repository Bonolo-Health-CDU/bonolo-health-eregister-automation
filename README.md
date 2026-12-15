# Bonolo CDU ↔ eRegister prescription repository

The demo stack for exchanging ART prescriptions between **eRegister** (Bahmni at the facilities) and the **Bonolo Health Central Dispensing Unit** (CDU, Odoo). Facilities publish prescriptions to a FHIR repository; the CDU picks them up, and publishes its fulfilment status back; an admin portal shows what is happening.

```
eRegister (facilities) ──┐
                         ├──► OpenHIM :5001 ──► HAPI FHIR R4 ──► PostgreSQL
CDU (Odoo)             ──┘    (auth, channels,   (validates every write
                               audit log)          against the CDU IG)

Admin browser ──► Portal :3000 ──(read-only)──► OpenHIM :5001
                     └──► Keycloak :8180 (portal users, roles, MFA)
```

- **OpenHIM is the only door.** Every client (eRegister, CDU, registry, portal) signs in to OpenHIM, which decides per channel what it may do and logs every request.
- **The contract is enforced by HAPI.** It installs the pinned implementation guide `ls.moh.bonolo.cdu` 0.4.0 (`igs/`) and rejects Patient, MedicationRequest and Task writes that don't conform. The IG and the agreed identifiers (`NAMING.md`) live in the `bonolo-cdu-fhir-ig` repository.
- **Synthetic data only.** Never load real patient data into this stack.
- **On a server** with real hostnames and HTTPS, follow [DEPLOYMENT.md](DEPLOYMENT.md) instead of the quick start below.

## Documentation

| You are | Start with |
|---|---|
| Building the eRegister side | The guide's [Exchange workflow](https://bonolo-health-cdu.github.io/bonolo-cdu-fhir-ig/exchange.html) page, then [How a prescription flows](#how-a-prescription-flows) and the Postman collection in `postman/` |
| Building the CDU side (Odoo) | The [bahmni-docker](https://github.com/Bonolo-Health-CDU/bahmni-docker) README, which links each CDU module; the exchange itself is in its `cdu_eregister` module |
| Running this stack | [Quick start](#quick-start), then [hapi/README.md](hapi/README.md) (contract validation) and [portal/README.md](portal/README.md) |

### Related repositories

| Repository | What it holds |
|---|---|
| [bonolo-cdu-fhir-ig](https://github.com/Bonolo-Health-CDU/bonolo-cdu-fhir-ig) | The FHIR contract between eRegister and the CDU: profiles, code lists and status values. Browse it at https://bonolo-health-cdu.github.io/bonolo-cdu-fhir-ig/ |
| bonolo-health-eregister-automation (this one) | The prescription repository that sits between them (HAPI FHIR, OpenHIM, Keycloak, the portal) and the Postman tests |
| [bahmni-docker](https://github.com/Bonolo-Health-CDU/bahmni-docker) | The CDU in Odoo (prescription workflow, eLMIS, Collect & Go, the eRegister client) and the print agent |

## Services

| Service | URL | Purpose |
|---|---|---|
| Repository portal | http://localhost:3000 | Dashboard, prescription search, integration health, reference data, user management |
| Keycloak | http://localhost:8180/admin | Portal users and roles (`admin` / `KEYCLOAK_ADMIN_PASSWORD`) |
| OpenHIM router | http://localhost:5001/fhir | The FHIR endpoint clients and Postman use |
| OpenHIM console | http://localhost:9000 | Clients, channels, transaction log (`root@openhim.org`) |
| OpenHIM API | https://localhost:8080 | Management API (self-signed certificate) |
| HAPI FHIR, direct | http://localhost:8095 | Debugging only; bypasses OpenHIM. Open `/`, not `/fhir` |

Internal only: `hapi-db`, `keycloak-db` (PostgreSQL) and `mongo` (OpenHIM).

## Quick start

Prerequisites: Docker with Compose v2, `curl`, `jq`, `openssl`, `sha512sum`, and Node.js 18+ for running the Postman collection with `npx newman`.

```sh
cp .env.example .env            # demo settings; never commit .env
docker compose up -d --build
./scripts/setup-openhim.sh      # OpenHIM clients, channels and the portal's read-only API user
./scripts/setup-keycloak.sh     # portal user-management access and login theme (safe to re-run)
```

`setup-openhim.sh` waits for HAPI to finish installing the IG (the first start takes a minute or two). Both scripts are idempotent.

Then check the whole flow with the Postman collection:

```sh
npx newman run postman/Bonolo_CDU_eRegister_FHIR_Repository.postman_collection.json --insecure
```

On fresh volumes all 45 requests and 71 assertions pass. Folders 06 and 08 *expect* failures: access refused (401) and contract rejections (422).

Open http://localhost:3000 and sign in as one of the demo users created on Keycloak's first start:

| User | Role | Can see |
|---|---|---|
| `repo.admin` | Administrator | Everything, including user management |
| `support.clerk` | Support | Dashboard, prescriptions, integration health |
| `programme.manager` | Programme manager | Dashboard only (aggregate figures, no patient data) |

Passwords are `PORTAL_DEMO_*_PASSWORD` in `.env`.

## How a prescription flows

Each prescription has one Task, which carries the CDU's progress in two fields: `Task.status` (the FHIR lifecycle) and `Task.businessStatus` (what the facility sees). The CDU writes them, and eRegister reads them back to update itself. The mapping from CDU workflow states is the Status Map tab of the data-mapping sheet.

### When there are no issues

| Step | Who | What happens on the repository | `status` / `businessStatus` |
|---|---|---|---|
| INT-01 Publish | eRegister | POSTs a transaction Bundle: Patient, MedicationRequest, Task owned by the CDU | `requested` / none |
| INT-02 Pull | CDU | Searches `Task?owner=Organization/1-LESOTHO-CDU&status=requested` and claims each Task | `accepted` / `received` |
| INT-03 Status | CDU | Production: batching, picking, dispensing, bagging and QA, boxing | `in-progress` / `in-preparation` |
| | CDU | Packed, waiting for the delivery run | `in-progress` / `ready-for-dispatch` |
| | CDU | Handed to Collect & Go | `in-progress` / `dispatched` |
| | CDU | Collect & Go confirms the patient collected the parcel (code 12). The time goes in `Task.executionPeriod.end` | **`completed` / `collected`** |
| INT-03 Read back | eRegister | Reads the Tasks of its open prescriptions and updates its own records (see below) | |

### Other outcomes

| Outcome | `status` / `businessStatus` | What happens next |
|---|---|---|
| Query | `on-hold` / `query-raised` | The CDU contacts the patient to resolve a detail |
| Returned to facility | `rejected` / `returned-to-facility`, reason in `statusReason` | The facility amends the MedicationRequest and sets the Task back to `requested`. Postman folder 09 runs this, with or without Odoo (see the folder's description) |
| Returned uncollected | `failed` / `uncollected-returned` | Collect & Go confirms the parcel is back at the CDU (code 11 or 16). Final |
| Cancelled by eRegister | eRegister cancels the MedicationRequest and the Task | The CDU cancels its prescription automatically if production hasn't started; otherwise an admin decides |
| Cancelled by the CDU | `cancelled` / `cancelled` | Final |

### How eRegister reads the status back

- **One prescription**, for the patient profile: `MedicationRequest?_id={id}&_revinclude=Task:focus`.
- **Keeping up to date:** eRegister keeps the list of prescriptions it still considers open and asks for their Tasks by identifier, up to 50 per request (a comma means OR):
  `Task?identifier=http://fhir.health.gov.ls/sid/cdu-fulfilment-task|{order UUID},…&_count=50`
- **Don't filter on status** (for example `status:not=completed`). A Task that completes drops out of such a search, so eRegister would never learn the parcel was collected.
- An order leaves the open list once its Task is `completed`, `failed` or `cancelled`. Keep polling `rejected` and `on-hold` Tasks: they are waiting for the facility or the patient.

Postman folder 05 runs both reads. Folder 04 also records a MedicationDispense (what was dispensed). Odoo doesn't publish one yet, and the FHIR contract doesn't define it: whether eRegister needs it is an open decision.

On the CDU side this is implemented by the `cdu_eregister` Odoo module in the `bahmni-docker` repository (`bahmni-standard/extra-odoo-addons/cdu_eregister`). Postman folders 03–04 play the CDU's part. Don't use them while Odoo's automatic sync is on, or Odoo claims the Tasks first.

### OpenHIM clients and channels

| Client | Role | May |
|---|---|---|
| `eregister` | eregister | Publish and amend prescriptions; read; reset a Task to `requested` |
| `eregister-<facility code>`, e.g. `eregister-a2141` | eregister | The same, one client per facility listed in `openhim/facility-clients.json`, so OpenHIM logs which facility sent each request |
| `cdu` | cdu | Update Tasks, record MedicationDispense; read |
| `registry-admin` | registry | Write reference data (Organization, Location, CodeSystem, ValueSet, ConceptMap); read |
| `portal` | portal | Read only |
| `portal-registry` | portal-registry | Add and edit facilities and pickup points (PUT Organization and Location), for the portal's Reference data page |

Channels are defined in `openhim/channels.json`; client passwords come from `.env`. Reference data (facilities, pickup points, the CDU) is created by Postman folder 01; administrators then maintain facilities and pickup points on the portal's Reference data page. Record ids follow `NAMING.md`: `Organization/{facility code}`, `Location/pup-{Collect & Go reference}`.

## Repository layout

| Path | What |
|---|---|
| `docker-compose.yml` | The whole stack |
| `.env.example` | Demo passwords and secrets; copy it to `.env` (git ignores `.env`) |
| `docker-compose.prod.yml`, `caddy/` | Server settings: HTTPS with Caddy, real hostnames, internal ports on `127.0.0.1`. See [DEPLOYMENT.md](DEPLOYMENT.md) |
| `hapi/` | Small derived HAPI image: installs the IG before validation rules are built, maps missing-profile errors to 422. See [hapi/README.md](hapi/README.md) |
| `igs/` | The pinned IG package (the contract) |
| `openhim/` | Channel definitions and console configuration |
| `keycloak/` | Realm (`bonolo-repository`: roles, clients, demo users) and the `bonolo` login theme with the Ministry of Health logo |
| `portal/` | Admin portal: Node/Fastify server and React UI. See [portal/README.md](portal/README.md) |
| `postman/` | End-to-end collection: reference data, publication, CDU pull and status, access control, contract rejections, cancellation and correction scenarios |
| `scripts/` | `setup-openhim.sh`, `setup-keycloak.sh`, `wait-for-hapi.sh`, `remove-old-contract.sh` (after a contract upgrade); for servers `new-env.sh` and `backup.sh` |

## Common tasks

| Task | How |
|---|---|
| Start from empty data | `docker compose down -v && docker compose up -d && ./scripts/setup-openhim.sh && ./scripts/setup-keycloak.sh`. This deletes all FHIR, OpenHIM and Keycloak data, including portal users. |
| Update the contract | Build the package in `bonolo-cdu-fhir-ig` (`./scripts/package.sh`), copy the tgz into `igs/` and update `version` and `packageUrl` in `hapi/application-bonolo.yaml`. Then restart `hapi-fhir` and remove the previous version's definitions; no data reset is needed. Steps: [hapi/README.md › Upgrading the contract](hapi/README.md#upgrading-the-contract). |
| Rebuild HAPI after Java changes | `docker compose build hapi-fhir && docker compose up -d hapi-fhir` |
| Rebuild the portal | `docker compose up -d --build portal` |
| Portal tests | `cd portal/server && npm install && npm test` |
| Change the login theme | Edit `keycloak/themes/bonolo`, then `docker compose up -d --force-recreate keycloak`. A plain restart keeps Keycloak's gzip cache of the old files. |

## Troubleshooting

- **OpenHIM console login does nothing.** Open https://localhost:8080/heartbeat in the same browser and accept the self-signed certificate first.
- **`setup-openhim.sh` fails with a `jq` parse error.** OpenHIM's root password no longer matches `.env` (the console asks you to change it at first login). Update `OPENHIM_ROOT_PASSWORD` locally; don't commit your real password.
- **`http://localhost:8095/fhir` asks for a password.** HAPI redirects the bare `/fhir` path to its public address, which is OpenHIM. Use http://localhost:8095/ or a full resource URL.
- **A write is rejected with 412 or 422.** The payload breaks the contract. The OperationOutcome says why, and the portal's Integration health page lists recent rejections.
- **Tasks are claimed before Postman folder 03 runs.** Odoo's `cdu_eregister` sync is on; switch off *Automatic Synchronisation* in CDU › Configuration › eRegister Integration.

## Security notes

This stack is for demos and development:

- **`.env.example` holds demo secrets.** A server gets its own random ones from `scripts/new-env.sh`. Keep real passwords out of git.
- **Self-signed certificate:** the portal skips certificate checks on the OpenHIM API (`OPENHIM_API_INSECURE_TLS`). In production, mount the CA and set `OPENHIM_API_CA_FILE`.
- **Keycloak** runs over plain HTTP on localhost. On a server it sits behind Caddy with HTTPS, and only its login pages are published ([DEPLOYMENT.md](DEPLOYMENT.md)).
