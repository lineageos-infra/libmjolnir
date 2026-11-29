<script setup lang="ts">
import libmjolnir, { libpit, OdinDevice, type DvifInfo } from 'libmjolnir'
import { version as libmjolnirVersion } from 'libmjolnir/package.json'
import { computed, ref } from 'vue'
import PartitionEntry from './components/PartitionEntry.vue'

const devicePit = ref<libpit.PitData>()
const connectedDevice = ref<OdinDevice>()
const lz4Supported = ref(false)
const dvifInfo = ref<DvifInfo>()

const infoGroups = computed(() => {
  const fields = dvifInfo.value?.fields ?? {}
  const definitions: { title: string; fields: [string, string][] }[] = [
    {
      title: 'Device & software',
      fields: [
        ['VENDOR', 'Chip vendor'],
        ['FWVER', 'Revision'],
        ['SALES', 'Region'],
        ['VER', 'Software version'],
        ['TMU_TEMP', 'CPU temperature']
      ]
    },
    {
      title: 'Storage',
      fields: [
        ['PRODUCT', 'Product'],
        ['CAPA', 'Capacity'],
        ['UN', 'Storage ID']
      ]
    }
  ]
  return definitions
    .map((group) => ({
      title: group.title,
      fields: group.fields
        .map(([key, label]) => ({ key, label, value: fields[key] }))
        .filter((field) => field.value)
    }))
    .filter((group) => group.fields.length)
})

const additionalInfo = computed(() => {
  const displayed = new Set([
    'MODEL',
    ...infoGroups.value.flatMap((group) => group.fields.map((field) => field.key))
  ])
  const labels: Record<string, string> = { DID: 'Device ID', RAND: 'Random string (Base64)' }
  return Object.entries(dvifInfo.value?.fields ?? {})
    .filter(([key]) => !displayed.has(key))
    .map(([key, value]) => ({ key, label: labels[key] ?? key, value }))
})

const verboseLogging = ref(true)
const defaultTimeout = ref(15000)
const resetOnInit = ref(false)
const busy = ref(false)
const operationStatus = ref('')
const operationError = ref('')

async function runOperation(label: string, operation: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  operationStatus.value = `${label}…`
  operationError.value = ''
  try {
    await operation()
    operationStatus.value = `${label} completed.`
  } catch (error) {
    operationStatus.value = ''
    operationError.value = error instanceof Error ? error.message : String(error)
    console.error(label, error)
  } finally {
    busy.value = false
  }
}

async function readPit(device: OdinDevice) {
  await device.beginSession()
  lz4Supported.value = device.lz4Supported
  devicePit.value = await device.getPitData()
}

async function setupDevice(device: OdinDevice) {
  console.log(device.usbDevice)
  await device.initialize()
  dvifInfo.value = device.dvifInfo

  connectedDevice.value = device

  device.onDisconnect(() => {
    connectedDevice.value = undefined
    devicePit.value = undefined
    dvifInfo.value = undefined
    console.log('device was disconnected')
  })

  await readPit(device)
}

function deviceOptions() {
  return {
    logging: verboseLogging.value,
    timeout: defaultTimeout.value,
    resetOnInit: resetOnInit.value
  }
}

async function requestDeviceAccess() {
  await runOperation('Connecting via WebUSB', async () => {
    await libmjolnir.requestDevice(deviceOptions()).then(setupDevice)
  })
}

async function requestSerialDeviceAccess() {
  await runOperation('Connecting via Web Serial', async () => {
    await libmjolnir.requestSerialDevice(deviceOptions()).then(setupDevice)
  })
}

async function refreshPit() {
  const device = connectedDevice.value
  if (device) await runOperation('Reading PIT', () => readPit(device))
}

async function rebootDevice() {
  const device = connectedDevice.value
  if (device) await runOperation('Rebooting device', () => device.reboot())
}

async function flashPartition(data: { name: string; data: Blob }) {
  const device = connectedDevice.value
  if (device) {
    await runOperation(`Flashing ${data.name}`, () =>
      device.flashPartition(data.name, data.data, { keepSessionOpen: true })
    )
  }
}

const pitFile = ref<File>()

function stagePitFile(event: Event) {
  pitFile.value = (event.target as HTMLInputElement).files?.[0]
}

async function flashPit() {
  if (!connectedDevice.value || !pitFile.value) {
    return
  }

  const device = connectedDevice.value
  const file = pitFile.value
  await runOperation('Flashing PIT', async () => {
    await device.flashPit(file, { keepSessionOpen: true })
    await readPit(device)
  })
}
</script>

<template>
  <header>
    <h1>libmjolnir example</h1>
    <p>libmjolnir version: {{ libmjolnirVersion }}</p>
  </header>
  <div class="connection-layout">
    <div class="connection-panel">
      <fieldset class="connection-options" :disabled="busy">
        <legend>Connection options</legend>
        <label class="option-row">
          <span>Verbose logging</span>
          <input v-model="verboseLogging" type="checkbox" />
        </label>
        <label class="option-row">
          <span>Packet timeout <small>(ms)</small></span>
          <input v-model="defaultTimeout" type="number" />
        </label>
        <label class="option-row">
          <span>Reset on initialize</span>
          <input v-model="resetOnInit" type="checkbox" />
        </label>
      </fieldset>
      <div class="connect-buttons">
        <button :disabled="busy || !!connectedDevice" @click="requestDeviceAccess">
          Connect via WebUSB
        </button>
        <button :disabled="busy || !!connectedDevice" @click="requestSerialDeviceAccess">
          Connect via Web Serial
        </button>
      </div>
      <p v-if="operationStatus" role="status" aria-live="polite">{{ operationStatus }}</p>
      <p v-if="operationError" role="alert">{{ operationError }}</p>
    </div>
    <section class="dvif-card" aria-labelledby="dvif-heading">
      <div class="dvif-heading">
        <div>
          <p class="eyebrow">Device information</p>
          <h2 id="dvif-heading">{{ dvifInfo?.fields.MODEL || 'Samsung device' }}</h2>
        </div>
        <span v-if="dvifInfo" class="badge supported">DVIF</span>
      </div>
      <template v-if="dvifInfo">
        <div class="dvif-groups">
          <div v-for="group in infoGroups" :key="group.title" class="dvif-group">
            <h3>{{ group.title }}</h3>
            <dl class="info-list">
              <div v-for="field in group.fields" :key="field.key" class="info-row">
                <dt>{{ field.label }}</dt>
                <dd>{{ field.value }}</dd>
              </div>
            </dl>
          </div>
        </div>
        <details v-if="additionalInfo.length" class="additional-info">
          <summary>Additional information</summary>
          <dl class="info-list">
            <div v-for="field in additionalInfo" :key="field.key" class="info-row">
              <dt>{{ field.label }}</dt>
              <dd class="identifier">{{ field.value }}</dd>
            </div>
          </dl>
        </details>
      </template>
      <p v-else class="dvif-empty" role="status">
        {{
          connectedDevice
            ? 'DVIF information is not available for this device.'
            : busy
              ? 'Reading device information…'
              : 'Connect a device to view its information.'
        }}
      </p>
    </section>
  </div>
  <section v-if="connectedDevice && devicePit?.entries?.length">
    <div class="device-info">
      <span>board type: {{ devicePit.boardType }}</span>
      <span class="badge" :class="{ supported: lz4Supported }">
        {{ lz4Supported ? 'LZ4 supported' : 'LZ4 not supported' }}
      </span>
      <button :disabled="busy" @click="rebootDevice">Reboot device</button>
      <button :disabled="busy" @click="refreshPit">Refresh PIT</button>
    </div>
    <div class="flash-pit">
      <label>Flash PIT: </label>
      <input type="file" accept=".pit" @change="stagePitFile" />
      <button :disabled="busy || !pitFile" @click="flashPit">Flash PIT</button>
    </div>
    <p class="hint">
      .lz4 files are flashed compressed when the device supports it, and decompressed on the host
      otherwise.
    </p>
    <table class="pit-table">
      <thead>
        <tr>
          <th>ID</th>
          <th>Partition</th>
          <th>Flash filename</th>
          <th>Device</th>
          <th>Binary</th>
          <th>Block size/offset</th>
          <th>Flash</th>
        </tr>
      </thead>
      <tbody>
        <partition-entry
          v-for="entry in devicePit.entries"
          :key="entry.identifier"
          :entry="entry"
          :busy="busy"
          @flash="flashPartition"
        />
      </tbody>
    </table>
  </section>
</template>

<style>
:root {
  color-scheme: light dark;
  --border: color-mix(in srgb, currentColor 20%, transparent);
  --surface: color-mix(in srgb, currentColor 7%, transparent);
}

body {
  font-family: system-ui, sans-serif;
  max-width: 64rem;
  margin: 0 auto;
  padding: 1.5rem;
  line-height: 1.5;
}

h1 {
  font-size: 1.5rem;
  margin-bottom: 0.25rem;
}

button,
input[type='file']::file-selector-button {
  padding: 0.3rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  background-color: var(--surface);
  font: inherit;
  font-size: 0.9rem;
  cursor: pointer;
}

button:enabled:hover,
input[type='file']::file-selector-button:hover {
  background-color: color-mix(in srgb, currentColor 14%, transparent);
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

input[type='number'] {
  padding: 0.2rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 0.375rem;
  font: inherit;
  font-size: 0.9rem;
}

input[type='file'] {
  font-size: 0.85rem;
}

input[type='file']::file-selector-button {
  margin-right: 0.625rem;
}

.connect-buttons {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.connection-layout {
  display: grid;
  grid-template-columns: minmax(17rem, 0.8fr) minmax(0, 1.4fr);
  gap: 1.25rem;
  align-items: start;
  margin-top: 1.5rem;
}

.connection-panel,
.dvif-card {
  min-width: 0;
}

.connection-options {
  display: grid;
  gap: 0.875rem;
  margin: 0 0 1rem;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
}

.connection-options legend {
  padding: 0 0.375rem;
  font-weight: 600;
  font-size: 0.9rem;
}

.option-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  font-size: 0.9rem;
}

.option-row input[type='number'] {
  width: 6rem;
}

.option-row small {
  opacity: 0.6;
}

.dvif-card {
  padding: 1.125rem 1.25rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: color-mix(in srgb, currentColor 2%, transparent);
}

.dvif-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.eyebrow {
  margin: 0 0 0.25rem;
  font-size: 0.75rem;
  opacity: 0.65;
}

.dvif-heading h2 {
  margin: 0;
  font-size: 1.25rem;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.dvif-groups {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: 0.5rem 1.5rem;
  margin-top: 1rem;
}

.dvif-group h3 {
  margin: 0 0 0.5rem;
  font-size: 0.8rem;
  font-weight: 600;
}

.info-list {
  margin: 0;
  font-size: 0.85rem;
}

.info-row {
  padding: 0.5rem 0;
  border-top: 1px solid var(--border);
}

.info-row dt {
  margin-bottom: 0.15rem;
  font-size: 0.75rem;
  opacity: 0.65;
}

.info-row dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.identifier {
  font-family: ui-monospace, monospace;
  font-size: 0.8rem;
}

.additional-info {
  margin-top: 1rem;
  font-size: 0.8rem;
}

.additional-info summary {
  padding: 0.5rem 0;
  cursor: pointer;
}

.dvif-empty {
  margin: 1rem 0 0;
  opacity: 0.65;
  font-size: 0.875rem;
}

@media (max-width: 700px) {
  .connection-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}

.device-info {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-top: 2rem;
}

.badge {
  border-radius: 1rem;
  padding: 0.15rem 0.7rem;
  font-size: 0.8rem;
  font-weight: 500;
  background-color: var(--surface);
  opacity: 0.8;
}

.badge.supported {
  color: light-dark(#15803d, #4ade80);
  background-color: color-mix(in srgb, currentColor 12%, transparent);
  opacity: 1;
}

.flash-pit {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 1rem;
}

.hint {
  font-size: 0.85rem;
  opacity: 0.6;
  margin: 0.5rem 0 1rem;
}

.pit-table {
  border-collapse: collapse;
  width: 100%;
  font-size: 0.9rem;
}

.pit-table th,
.pit-table td {
  padding: 0.5rem 0.75rem;
  text-align: left;
}

.pit-table th {
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  opacity: 0.6;
  border-bottom: 2px solid var(--border);
}

.pit-table td {
  border-bottom: 1px solid var(--border);
}

.pit-table tbody tr:hover {
  background-color: var(--surface);
}

.flash-cell {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
</style>
