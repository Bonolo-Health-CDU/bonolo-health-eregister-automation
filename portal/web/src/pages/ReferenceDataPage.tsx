import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  LoadingOverlay,
  Menu,
  Modal,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Timeline,
  Title,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconBuildingHospital,
  IconCheck,
  IconDots,
  IconHistory,
  IconInfoCircle,
  IconMapPin,
  IconPencil,
  IconPlus,
  IconSearch,
} from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  api,
  type ReferenceDataList,
  type ReferenceHistoryEntry,
  type ReferenceInput,
  type ReferenceKind,
  type ReferenceRecord,
} from "../api";
import { formatDate, formatDateTime } from "../format";

const NOUN: Record<ReferenceKind, string> = { facilities: "facility", "pickup-points": "pickup point" };

/** Add (record null) or edit a facility or pickup point. */
function RecordModal(props: {
  kind: ReferenceKind;
  record: ReferenceRecord | null;
  lists: ReferenceDataList;
  onClose: () => void;
  onSaved: (record: ReferenceRecord, created: boolean) => void;
}) {
  const { kind, record, lists } = props;
  const facility = kind === "facilities";
  const [form, setForm] = useState<ReferenceInput>({
    code: record?.code ?? "",
    name: record?.name ?? "",
    type: record?.type ?? "",
    district: record?.district ?? "",
    operator: record?.operator ?? (record ? "" : "Collect & Go"),
    active: record?.active ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (changes: Partial<ReferenceInput>) => setForm({ ...form, ...changes });
  const deactivating = record?.active && !form.active;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const request = record
      ? api.updateReference(kind, record.code, form, record.version ?? "")
      : api.addReference(kind, form);
    request
      .then((saved) => props.onSaved(saved, !record))
      .catch((err: Error) => setError(err.message))
      .finally(() => setSaving(false));
  };

  const typeOptions = facility
    ? lists.facilityTypes
    : lists.pickupTypes.map((type) => ({ value: type.code, label: type.label }));

  return (
    <Modal
      opened
      onClose={props.onClose}
      title={record ? `Edit ${record.name}` : `Add a ${NOUN[kind]}`}
      size="lg"
      centered
    >
      <form onSubmit={submit}>
        <Stack>
          {error && (
            <Alert color="red" icon={<IconAlertTriangle size={18} />}>
              {error}
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <TextInput
              label={facility ? "DHIS2 code" : "Pickup point code"}
              description={
                record
                  ? "The record's ID: it cannot change."
                  : facility
                    ? "District letter and four digits, e.g. B2148. eRegister sends this code."
                    : "The operator's code, e.g. 501 for Maseru Mall."
              }
              required={!record}
              disabled={Boolean(record)}
              value={form.code}
              onChange={(event) => set({ code: event.currentTarget.value })}
              data-autofocus={!record || undefined}
            />
            <TextInput
              label="Name"
              description={facility ? "As the CDU should show it" : "As shown to patients and the CDU"}
              required
              value={form.name}
              onChange={(event) => set({ name: event.currentTarget.value })}
            />
            <Select
              label="Type"
              required
              data={typeOptions}
              value={form.type || null}
              onChange={(value) => set({ type: value ?? "" })}
              allowDeselect={false}
            />
            <Select
              label="District"
              required
              searchable
              data={lists.districts}
              value={form.district || null}
              onChange={(value) => set({ district: value ?? "" })}
              allowDeselect={false}
            />
            {!facility && (
              <TextInput
                label="Operator"
                description="Who runs it, e.g. Collect & Go"
                value={form.operator}
                onChange={(event) => set({ operator: event.currentTarget.value })}
              />
            )}
          </SimpleGrid>
          {!record && (
            <Text size="xs" c="dimmed">
              Check the code before saving. It becomes the record's ID ({facility ? "Organization/" : "Location/pup-"}
              {form.code.trim() || "…"}) and cannot be changed later.
            </Text>
          )}
          {record && (
            <Switch
              label="Active"
              description={`Inactive ${NOUN[kind]}s stay in the repository, so existing prescriptions still show them.`}
              checked={form.active}
              onChange={(event) => set({ active: event.currentTarget.checked })}
            />
          )}
          {deactivating && (
            <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />}>
              Deactivating marks the {NOUN[kind]} as no longer in use. It does not stop eRegister from sending prescriptions
              that point to it: tell the eRegister team as well.
            </Alert>
          )}
          {record && facility && (
            <Alert color="blue" variant="light" icon={<IconInfoCircle size={18} />}>
              The CDU copies a facility's details when its first prescription arrives and does not pick up later edits.
              After changing the name or district, update the facility in the CDU too.
            </Alert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={props.onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={saving} disabled={!form.type || !form.district}>
              {record ? "Save changes" : `Add ${NOUN[kind]}`}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function HistoryModal(props: { record: ReferenceRecord; onClose: () => void }) {
  const [items, setItems] = useState<ReferenceHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .referenceHistory(props.record.kind, props.record.code)
      .then((result) => setItems(result.items))
      .catch((err: Error) => setError(err.message));
  }, [props.record]);

  return (
    <Modal opened onClose={props.onClose} title={`History of ${props.record.name}`} size="lg" centered>
      {error && (
        <Alert color="red" icon={<IconAlertTriangle size={18} />}>
          {error}
        </Alert>
      )}
      {!items && !error && (
        <Group justify="center" py="lg">
          <Loader size="sm" />
        </Group>
      )}
      {items && (
        <Timeline bulletSize={22} lineWidth={2} mt="xs">
          {items.map((item) => (
            <Timeline.Item
              key={item.version}
              bullet={<IconHistory size={12} />}
              title={
                <Text size="sm" fw={500}>
                  {item.changes.length ? item.changes.join(" · ") : "Saved without changes"}
                </Text>
              }
            >
              <Text size="xs" c="dimmed">
                {formatDateTime(item.at)} · version {item.version}
                {item.by ? ` · ${item.by}` : ""}
              </Text>
            </Timeline.Item>
          ))}
        </Timeline>
      )}
    </Modal>
  );
}

function RecordTable(props: {
  kind: ReferenceKind;
  records: ReferenceRecord[];
  lists: ReferenceDataList;
  onEdit: (record: ReferenceRecord) => void;
  onHistory: (record: ReferenceRecord) => void;
}) {
  const facility = props.kind === "facilities";
  const typeLabel = (record: ReferenceRecord) =>
    facility ? record.type : (props.lists.pickupTypes.find((type) => type.code === record.type)?.label ?? record.type);
  if (!props.records.length) {
    return (
      <Text c="dimmed" ta="center" py="xl">
        No {NOUN[props.kind]}s match.
      </Text>
    );
  }
  return (
    <Table.ScrollContainer minWidth={720}>
      <Table verticalSpacing="sm" horizontalSpacing="md" highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Code</Table.Th>
            <Table.Th>Name</Table.Th>
            <Table.Th>Type</Table.Th>
            <Table.Th>District</Table.Th>
            {!facility && <Table.Th>Operator</Table.Th>}
            <Table.Th>Status</Table.Th>
            <Table.Th>Last changed</Table.Th>
            <Table.Th w={48} />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {props.records.map((record) => (
            <Table.Tr key={record.reference} style={{ opacity: record.active ? 1 : 0.6 }}>
              <Table.Td>
                <Text size="sm" ff="monospace">
                  {record.code}
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm" fw={500}>
                  {record.name}
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{typeLabel(record) ?? "—"}</Text>
              </Table.Td>
              <Table.Td>
                {record.district ? (
                  <Text size="sm">{record.district}</Text>
                ) : (
                  <Text size="sm" c="orange">
                    Not set
                  </Text>
                )}
              </Table.Td>
              {!facility && (
                <Table.Td>
                  <Text size="sm">{record.operator ?? "—"}</Text>
                </Table.Td>
              )}
              <Table.Td>
                <Badge color={record.active ? "teal" : "gray"} variant={record.active ? "light" : "outline"} size="sm">
                  {record.active ? "Active" : "Inactive"}
                </Badge>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{formatDate(record.lastUpdated)}</Text>
              </Table.Td>
              <Table.Td>
                <Menu position="bottom-end" withinPortal>
                  <Menu.Target>
                    <ActionIcon variant="subtle" color="gray" aria-label={`Actions for ${record.name}`}>
                      <IconDots size={18} />
                    </ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item
                      leftSection={<IconPencil size={16} />}
                      onClick={() => props.onEdit(record)}
                      disabled={!props.lists.editable}
                    >
                      Edit
                    </Menu.Item>
                    <Menu.Item leftSection={<IconHistory size={16} />} onClick={() => props.onHistory(record)}>
                      History
                    </Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export function ReferenceDataPage() {
  const [lists, setLists] = useState<ReferenceDataList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<ReferenceKind>("facilities");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<{ record: ReferenceRecord | null } | null>(null);
  const [history, setHistory] = useState<ReferenceRecord | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    api
      .referenceData()
      .then((result) => {
        setLists(result);
        setError(null);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  const records = useMemo(() => {
    const all = (tab === "facilities" ? lists?.facilities : lists?.pickupPoints) ?? [];
    const term = search.trim().toLowerCase();
    return term
      ? all.filter((record) =>
          [record.code, record.name, record.district ?? "", record.operator ?? ""].some((value) =>
            value.toLowerCase().includes(term),
          ),
        )
      : all;
  }, [lists, tab, search]);

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-end">
        <div>
          <Title order={2}>Reference data</Title>
          <Text c="dimmed" size="sm">
            The facilities and pickup points that eRegister's prescriptions point to.
          </Text>
        </div>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={() => setEditing({ record: null })}
          disabled={!lists?.editable}
        >
          Add {NOUN[tab]}
        </Button>
      </Group>

      {notice && (
        <Alert color="teal" icon={<IconCheck size={18} />} withCloseButton onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {error && (
        <Alert color="red" icon={<IconAlertTriangle size={18} />} title="Could not load reference data">
          {error}
        </Alert>
      )}
      {lists && !lists.editable && (
        <Alert color="yellow" icon={<IconInfoCircle size={18} />} title="Read-only">
          Editing is not set up on this server: the portal has no registry client (PORTAL_REGISTRY_PASSWORD). See the
          portal README.
        </Alert>
      )}

      <Card withBorder padding={0} pos="relative">
        <LoadingOverlay visible={loading && !lists} />
        <Tabs value={tab} onChange={(value) => setTab((value as ReferenceKind) ?? "facilities")}>
          <Tabs.List px="md" pt="xs">
            <Tabs.Tab value="facilities" leftSection={<IconBuildingHospital size={16} />}>
              Facilities{lists ? ` (${lists.facilities.length})` : ""}
            </Tabs.Tab>
            <Tabs.Tab value="pickup-points" leftSection={<IconMapPin size={16} />}>
              Pickup points{lists ? ` (${lists.pickupPoints.length})` : ""}
            </Tabs.Tab>
          </Tabs.List>
        </Tabs>
        <Group p="md">
          <TextInput
            placeholder="Search by code, name or district"
            leftSection={<IconSearch size={16} />}
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
            w={{ base: "100%", sm: 340 }}
            aria-label={`Search ${NOUN[tab]}s`}
          />
        </Group>
        {lists && (
          <RecordTable
            kind={tab}
            records={records}
            lists={lists}
            onEdit={(record) => setEditing({ record })}
            onHistory={setHistory}
          />
        )}
      </Card>

      <Text size="xs" c="dimmed">
        Records are deactivated rather than deleted, because prescriptions refer to them. Every change is kept as a new
        version, with the administrator who made it.
      </Text>

      {editing && lists && (
        <RecordModal
          kind={tab}
          record={editing.record}
          lists={lists}
          onClose={() => setEditing(null)}
          onSaved={(record, created) => {
            setEditing(null);
            setNotice(`${record.name} (${record.code}) was ${created ? "added" : "updated"}.`);
            load();
          }}
        />
      )}
      {history && <HistoryModal record={history} onClose={() => setHistory(null)} />}
    </Stack>
  );
}
