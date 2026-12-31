<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { FeederTelemetry, PrinterTelemetry } from '../../../../packages/shared/src';
import { api } from '../lib/api';

const props = defineProps<{
  printerId: string;
  online?: boolean;
  checkedAt: string | null;
  timezone?: string;
}>();
const report = ref<PrinterTelemetry | null>(null);
const failed = ref(false);
const expired = ref(false);
const loading = ref(false);

async function loadLast(signal: AbortSignal) {
  try {
    const stored = await api<{ telemetry: PrinterTelemetry | null }>(
      `/printers/${props.printerId}/telemetry/last`,
      { signal },
    );
    if (!signal.aborted && stored.telemetry) report.value = stored.telemetry;
  } catch {
    // A missing or temporarily unavailable stored snapshot keeps the current view.
  }
}

watch(
  () => [props.checkedAt, props.online] as const,
  async (_, __, onCleanup) => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    if (document.hidden) return;
    if (props.online === true && props.checkedAt) {
      loading.value = true;
      try {
        const next = await api<PrinterTelemetry>(`/printers/${props.printerId}/telemetry`, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          report.value = next;
          failed.value = false;
        }
      } catch {
        if (!controller.signal.aborted) {
          failed.value = true;
          await loadLast(controller.signal);
        }
      } finally {
        if (!controller.signal.aborted) loading.value = false;
      }
      return;
    }
    failed.value = false;
    loading.value = !report.value;
    try {
      await loadLast(controller.signal);
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  },
  { immediate: true },
);

watch(report, (value, _, onCleanup) => {
  if (!value) return;
  const remaining = Date.parse(value.reportedAt) + 90_000 - Date.now();
  expired.value = remaining <= 0;
  const timer = setTimeout(
    () => {
      expired.value = true;
    },
    Math.max(0, remaining),
  );
  onCleanup(() => clearTimeout(timer));
});
const stale = computed(() => !props.online || !props.checkedAt || failed.value || expired.value);
const offline = computed(() => props.online === false);
const realtimeUnavailable = computed(() => !!report.value && stale.value);
const states: Record<string, string> = {
  IDLE: '空闲',
  RUNNING: '打印中',
  PAUSE: '已暂停',
  PREPARE: '准备中',
  FINISH: '已完成',
  FAILED: '打印失败',
  SLICING: '切片中',
};
const active = computed(
  () => report.value && ['RUNNING', 'PAUSE', 'PREPARE', 'SLICING'].includes(report.value.state),
);
const time = computed(() =>
  report.value
    ? new Intl.DateTimeFormat('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone: props.timezone || 'Asia/Shanghai',
      }).format(new Date(report.value.reportedAt))
    : '',
);

function formatTemperature(value: number) {
  return Math.round(value) + '°C';
}
function tempText(value: number | null) {
  return realtimeUnavailable.value || value === null ? '—' : formatTemperature(value);
}
function targetText(target: number | null) {
  if (realtimeUnavailable.value || target === null) return '—';
  return target === 0 ? '未加热' : '目标 ' + formatTemperature(target);
}
type TelemetrySlot = FeederTelemetry['slots'][number];
function slotLabel(slot: TelemetrySlot) {
  if (slot.occupied === false) return '空';
  return slot.material ?? (slot.occupied ? '已装料' : '未知');
}
const dryingLabels = ['未烘干', '正在检查', '烘干中', '冷却中', '正在停止', '烘干异常', '烘干异常'];
const feeders = computed(() => [
  ...(report.value?.ams2Pro ?? []).map((unit) => ({
    name: 'AMS 2 Pro',
    unit,
    climate: unit,
  })),
  ...(report.value?.bmcu ?? []).map((unit) => ({ name: 'BMCU', unit, climate: null })),
]);
</script>

<template>
  <section v-if="online || report || loading" class="device-telemetry" aria-label="打印状态与温度">
    <div class="telemetry-head">
      <div class="telemetry-state">
        <span
          class="telemetry-signal"
          :class="{ live: online && !stale, stale: stale && report }"
          aria-hidden="true"
        />
        <strong
          ><template v-if="stale && report">{{
            offline ? '设备离线 · 上次状态 · ' : '上次状态 · '
          }}</template
          >{{ report ? states[report.state] || '状态待识别' : '设备遥测' }}</strong
        >
      </div>
      <small v-if="report" class="telemetry-time"
        >{{ stale ? '上次读数' : '采样于' }} {{ time }}</small
      >
    </div>
    <template v-if="report">
      <div v-if="active && !stale" class="print-progress">
        <div class="print-progress-head">
          <strong>{{ report.progress === null ? '打印中' : report.progress + '%' }}</strong>
          <div class="print-progress-meta">
            <span v-if="report.layer !== null && report.layers"
              >第 {{ report.layer }} / {{ report.layers }} 层</span
            >
            <span v-if="report.remainingMinutes !== null"
              >预计剩余 {{ report.remainingMinutes }} 分钟</span
            >
          </div>
        </div>
        <progress
          v-if="report.progress !== null"
          :value="report.progress"
          max="100"
          aria-label="打印进度"
        />
      </div>
      <div class="telemetry-temps">
        <div v-for="sensor in report.temperatures" :key="sensor.name" class="temp-card">
          <span class="temp-label">{{ sensor.name }}</span>
          <strong class="temp-value" :class="{ placeholder: realtimeUnavailable }">{{
            tempText(sensor.current)
          }}</strong>
          <small class="temp-target">{{ targetText(sensor.target) }}</small>
        </div>
      </div>
      <section
        v-for="{ name, unit, climate } in feeders"
        :key="unit.id"
        class="ams-monitor"
        :aria-label="name + ' 状态'"
      >
        <div class="ams-monitor-heading">
          <div class="ams-title">
            <span class="ams-badge">{{ name }}</span>
            <span v-if="feeders.length > 1" class="ams-unit">#{{ unit.id + 1 }}</span>
          </div>
          <small v-if="climate" class="ams-drying" :class="{ active: climate.dryingStatus === 2 }">
            {{ dryingLabels[climate.dryingStatus] ?? '烘干状态未知' }}
            <template v-if="climate.dryingStatus === 2 && climate.dryingMinutes">
              · 剩余 {{ climate.dryingMinutes }} 分钟
            </template>
          </small>
        </div>
        <dl v-if="climate" class="ams-climate">
          <div class="climate-card">
            <dt>料仓温度</dt>
            <dd>
              <strong :class="{ placeholder: realtimeUnavailable }">{{
                realtimeUnavailable || climate.temperature === null
                  ? '—'
                  : formatTemperature(climate.temperature)
              }}</strong>
            </dd>
          </div>
          <div class="climate-card">
            <dt>相对湿度</dt>
            <dd>
              <strong :class="{ placeholder: realtimeUnavailable }">{{
                realtimeUnavailable || climate.humidityPercent === null
                  ? '—'
                  : climate.humidityPercent + '%'
              }}</strong>
            </dd>
          </div>
        </dl>
        <ul class="ams-monitor-slots" :aria-label="name + ' 槽位'">
          <li
            v-for="slot in unit.slots"
            :key="slot.number"
            class="slot-tile"
            :class="{
              empty: slot.occupied === false,
              'has-color': !!slot.colorHex && slot.occupied !== false,
            }"
            :style="
              slot.colorHex && slot.occupied !== false
                ? { '--slot-color': slot.colorHex }
                : undefined
            "
          >
            <span class="slot-tile-swatch" aria-hidden="true">
              <i
                v-if="slot.colorHex && slot.occupied !== false"
                :style="{ backgroundColor: slot.colorHex }"
              />
              <i v-else class="empty" />
            </span>
            <span class="slot-tile-body">
              <small>槽位 {{ slot.number }}</small>
              <strong>{{ slotLabel(slot) }}</strong>
            </span>
          </li>
        </ul>
      </section>
    </template>
    <div v-else class="telemetry-placeholder">
      <span class="telemetry-signal" :class="{ loading }" aria-hidden="true" />
      <p>{{ loading ? '正在读取设备快照…' : '暂未收到设备快照' }}</p>
    </div>
  </section>
</template>
