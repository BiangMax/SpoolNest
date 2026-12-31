<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue';
import {
  Plus,
  Printer,
  Link2,
  Unplug,
  Settings2,
  Clock3,
  Info,
  RefreshCw,
  Radio,
  Check,
  ChevronDown,
} from 'lucide-vue-next';
import {
  SelectRoot,
  SelectTrigger,
  SelectPortal,
  SelectContent,
  SelectViewport,
  SelectItem,
  SelectItemText,
  SelectItemIndicator,
} from 'reka-ui';
import PrinterTelemetryPanel from '../components/PrinterTelemetryPanel.vue';
import PageHeading from '../components/PageHeading.vue';
import { useWorkspace } from '../lib/store';
import { printerModelImage } from '../lib/printer-images';
import { date, grams, shortId } from '../lib/format';
import { type Printer as PrinterType, type PrinterPresence } from '../../../../packages/shared/src';
import Modal from '../components/Modal.vue';
import EmptyState from '../components/EmptyState.vue';
import { api } from '../lib/api';
const store = useWorkspace(),
  open = ref(false),
  editing = ref<PrinterType | null>(null),
  error = ref(''),
  saving = ref(false),
  syncingDevices = ref(false),
  binding = ref<{ id: string; name: string; spoolId: string | null } | null>(null),
  spoolId = ref(''),
  slotPrinter = ref<PrinterType | null>(null),
  history = ref<any[] | null>(null);
const bindingSpools = computed(() => store.spools.filter((spool) => spool.status !== 'archived'));
const selectedSpool = computed(() =>
  bindingSpools.value.find((spool) => spool.id === spoolId.value),
);
const presence = ref<PrinterPresence>({ checkedAt: null, online: {} });
const onlineCount = computed(
  () => store.printers.filter((p) => presence.value.online[p.id] === true).length,
);
const reading = ref(false),
  failed = ref(false);
const enabled = computed(() => !!(store.data?.sync.enabled && store.data.sync.configured));
const lookupKey = computed(() =>
  enabled.value
    ? JSON.stringify(store.printers.filter((p) => p.serial).map((p) => [p.id, p.serial]))
    : '[]',
);
function slotSpool(spoolId: string | null) {
  return spoolId ? store.spools.find((s) => s.id === spoolId) : undefined;
}
let request: AbortController | undefined;
async function refresh() {
  if (document.hidden || lookupKey.value === '[]' || reading.value) return;
  const controller = new AbortController();
  request = controller;
  reading.value = true;
  try {
    const result = await api<PrinterPresence>('/printers/presence', { signal: controller.signal });
    if (!controller.signal.aborted) {
      presence.value = result;
      failed.value = false;
    }
  } catch {
    if (!controller.signal.aborted) {
      failed.value = true;
      presence.value = { checkedAt: null, online: {} };
    }
  } finally {
    if (!controller.signal.aborted) reading.value = false;
  }
}
function resetPresence() {
  request?.abort();
  presence.value = { checkedAt: null, online: {} };
  reading.value = false;
  failed.value = false;
  void refresh();
}
watch(lookupKey, resetPresence, { immediate: true });
async function syncDevices() {
  if (!enabled.value || syncingDevices.value) return;
  syncingDevices.value = true;
  try {
    await api('/printers/sync', { method: 'POST' });
    await store.load();
  } catch {
    // Keep any already stored devices visible when the cloud list is temporarily unavailable.
  } finally {
    syncingDevices.value = false;
  }
}
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  timer = setInterval(refresh, 60_000);
  document.addEventListener('visibilitychange', resetPresence);
  void syncDevices();
});
onUnmounted(() => {
  clearInterval(timer);
  request?.abort();
  document.removeEventListener('visibilitychange', resetPresence);
});
function status(p: PrinterType) {
  const online = presence.value.online[p.id];
  if (online === true) return '在线';
  if (online === false) return '离线';
  if (!enabled.value) return '云端未连接';
  if (!p.serial) return '未填序列号';
  if (reading.value) return '读取中';
  return failed.value ? '状态未知' : '云端未匹配';
}
const form = reactive({ name: '', model: 'A1 mini', serial: '', connection: 'manual' }),
  slot = reactive({ name: '', kind: 'ams', extruderId: '' });
function add(p: PrinterType | null = null) {
  editing.value = p;
  Object.assign(
    form,
    p
      ? { name: p.name, model: p.model, serial: p.serial || '', connection: p.connection }
      : { name: '', model: 'A1 mini', serial: '', connection: 'manual' },
  );
  error.value = '';
  open.value = true;
}
async function save() {
  saving.value = true;
  error.value = '';
  try {
    await store.mutate(
      editing.value ? `/printers/${editing.value.id}` : '/printers',
      { ...form, serial: form.serial || null },
      editing.value ? 'PUT' : 'POST',
    );
    open.value = false;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
async function bind() {
  if (!binding.value) return;
  saving.value = true;
  error.value = '';
  try {
    await store.mutate(
      `/slots/${binding.value.id}/assignment`,
      { spoolId: spoolId.value || null },
      'PUT',
      '槽位绑定已更新，历史已保存',
    );
    binding.value = null;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
function visibleSlots(printer: PrinterType) {
  return printer.model === 'A1 mini'
    ? printer.slots.filter(
        (source) => source.kind !== 'ams_lite' || !/^AMS lite · [1-4]$/.test(source.name),
      )
    : printer.slots;
}
function openAddSlot(printer: PrinterType) {
  slotPrinter.value = printer;
  const singleNozzle = printer.model === 'A1 mini';
  Object.assign(slot, {
    name: '',
    kind: singleNozzle ? 'external' : 'ams',
    extruderId: singleNozzle ? (printer.extruders[0]?.id ?? '') : '',
  });
  error.value = '';
}
async function addSlot() {
  if (!slotPrinter.value) return;
  saving.value = true;
  error.value = '';
  try {
    await store.mutate(
      `/printers/${slotPrinter.value.id}/slots`,
      { ...slot, extruderId: slot.extruderId || null },
      'POST',
      '手动供料来源已添加',
    );
    slotPrinter.value = null;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
async function showHistory() {
  try {
    history.value = await api<any[]>('/assignments');
  } catch (e) {
    store.toast((e as Error).message);
  }
}
</script>
<template>
  <PageHeading title="打印机管理" description="查看实时状态，管理供料来源与实体料卷绑定。">
    <button class="button" @click="showHistory"><Clock3 :size="16" />绑定历史</button
    ><button class="button primary" @click="add()"><Plus :size="16" />添加打印机</button>
  </PageHeading>
  <div v-if="store.printers.length" class="printer-overview panel">
    <div class="printer-overview-lead">
      <span class="printer-overview-icon"><Radio :size="18" /></span>
      <div>
        <strong>设备状态</strong>
        <small role="status">{{
          failed
            ? '云端暂不可用'
            : presence.checkedAt
              ? '云端读取于 ' + date(presence.checkedAt, store.data?.settings.timezone)
              : enabled
                ? '按设备序列号匹配云端'
                : '拓竹云端未连接'
        }}</small>
      </div>
    </div>
    <div class="printer-overview-stats">
      <span class="printer-stat"
        ><i class="status-dot green" />在线 <strong>{{ onlineCount }}</strong></span
      ><span class="printer-stat"
        ><i class="status-dot gray" />共 <strong>{{ store.printers.length }}</strong> 台</span
      >
    </div>
    <div class="printer-overview-actions">
      <button class="button small" :disabled="syncingDevices || !enabled" @click="syncDevices">
        <RefreshCw :size="14" :class="{ spinning: syncingDevices }" />{{
          syncingDevices ? '同步中…' : '同步设备'
        }}
      </button>
      <button v-if="lookupKey !== '[]'" class="button small" :disabled="reading" @click="refresh">
        <RefreshCw :size="14" :class="{ spinning: reading }" />{{
          reading ? '读取中…' : '刷新状态'
        }}
      </button>
    </div>
  </div>
  <div v-if="store.printers.length" class="printer-grid">
    <section
      v-for="p in store.printers"
      :key="p.id"
      class="panel printer-card"
      :class="{ 'is-online': presence.online[p.id] === true }"
    >
      <header class="printer-card-head">
        <div class="printer-identity">
          <div class="printer-title-row">
            <span class="device-model">{{ p.model }}</span>
            <span class="presence-badge" :class="{ online: presence.online[p.id] === true }"
              ><i />{{ status(p) }}</span
            >
          </div>
          <h2>{{ p.name }}</h2>
          <div class="printer-identifiers">
            <span class="printer-id-chip">
              <Link2 :size="12" />{{ p.serial || '未填写序列号' }}
            </span>
            <span v-if="p.connection === 'cloud'" class="printer-id-chip subtle">云端绑定</span>
          </div>
        </div>
        <div class="printer-visual" aria-hidden="true">
          <img
            v-if="printerModelImage(p.model)"
            class="printer-product-photo"
            :src="printerModelImage(p.model) || undefined"
            alt=""
          />
        </div>
        <button class="icon-button printer-edit-button" aria-label="编辑打印机" @click="add(p)">
          <Settings2 :size="17" />
        </button>
      </header>
      <PrinterTelemetryPanel
        v-if="enabled && p.serial"
        :key="p.serial + p.model"
        :printer-id="p.id"
        :online="presence.online[p.id]"
        :checked-at="presence.checkedAt"
        :timezone="store.data?.settings.timezone"
      />
      <div class="printer-meta">
        <div class="printer-meta-card">
          <span class="meta-icon"><Clock3 :size="15" /></span>
          <div>
            <small>任务同步</small>
            <strong>{{
              p.lastSyncAt ? date(p.lastSyncAt, store.data?.settings.timezone) : '尚无记录'
            }}</strong>
          </div>
        </div>
        <div v-if="p.model !== 'A1 mini'" class="printer-meta-card">
          <span class="meta-icon"><Link2 :size="15" /></span>
          <div>
            <small>供料绑定</small>
            <strong
              >{{ visibleSlots(p).filter((s) => s.spoolId).length }} /
              {{ visibleSlots(p).length }} 个来源</strong
            >
          </div>
        </div>
      </div>
      <div v-if="p.model !== 'A1 mini' && p.extruders.length" class="printer-extruders">
        <div class="printer-section-label">喷嘴</div>
        <div class="extruder-list">
          <span v-for="e in p.extruders" :key="e.id"><i class="extruder-icon" />{{ e.name }}</span>
        </div>
      </div>
      <div class="printer-supplies">
        <div class="printer-supplies-head">
          <div class="printer-section-label">供料来源与料卷绑定</div>
          <small v-if="visibleSlots(p).length"
            >{{ visibleSlots(p).filter((s) => s.spoolId).length }} /
            {{ visibleSlots(p).length }} 已绑定</small
          >
        </div>
        <div v-if="visibleSlots(p).length" class="slots">
          <button
            v-for="(s, i) in visibleSlots(p)"
            :key="s.id"
            class="slot-row"
            :class="{ 'is-bound': !!s.spoolId }"
            @click="
              binding = s;
              spoolId = s.spoolId || '';
              error = '';
            "
          >
            <span class="slot-number">{{ s.kind === 'external' ? 'E' : i + 1 }}</span>
            <div class="grow slot-title">
              <strong>{{ s.name }}</strong>
              <small v-if="p.model !== 'A1 mini'">{{
                p.extruders.find((e) => e.id === s.extruderId)?.name || '未指定喷嘴'
              }}</small>
            </div>
            <template v-if="slotSpool(s.spoolId)">
              <span
                class="slot-color"
                :style="{ backgroundColor: slotSpool(s.spoolId)?.product.colorHex }"
              />
              <div class="slot-spool">
                <strong
                  >{{ slotSpool(s.spoolId)?.product.brand }}
                  {{ slotSpool(s.spoolId)?.product.material }}</strong
                ><small
                  >#{{ shortId(s.spoolId || '') }} ·
                  {{ grams(slotSpool(s.spoolId)?.remainingMg || 0) }}g</small
                >
              </div>
            </template>
            <template v-else>
              <span class="slot-unbound">点击绑定料卷</span>
            </template>
            <Link2 :size="15" class="slot-link-icon" />
          </button>
        </div>
        <div v-else class="printer-empty">
          <span class="printer-empty-icon"><Link2 :size="18" /></span>
          <div>
            <strong>尚未添加供料来源</strong>
            <p>添加 AMS 或外置料架，并指定对应喷嘴。</p>
          </div>
        </div>
        <button class="printer-add-slot" @click="openAddSlot(p)">
          <Plus :size="15" />添加手动供料来源
        </button>
      </div>
    </section>
  </div>
  <p v-if="store.printers.length" class="printer-footnote">
    <Info :size="15" />供料位置与喷嘴映射由你维护，旧任务保留当时的绑定记录。
  </p>
  <EmptyState
    :icon="Printer"
    v-else
    title="为你的工作室添加一台打印机"
    description="先记录设备和料卷绑定。无需连接云端，也可以管理库存与打印任务。"
    ><button class="button primary" @click="add()">
      <Plus :size="16" />添加打印机
    </button></EmptyState
  ><Modal
    v-model:open="open"
    :title="editing ? '编辑打印机' : '添加打印机'"
    description="序列号用于匹配云端设备；可暂时留空。"
    ><form id="printer-form" class="form-grid" @submit.prevent="save">
      <label class="field full"
        ><span>设备名称 *</span
        ><input
          v-model="form.name"
          required
          maxlength="100"
          placeholder="例如 工作台 A1 mini" /></label
      ><label class="field"
        ><span>机型 *</span
        ><input
          v-model="form.model"
          list="printer-models"
          required
          :disabled="!!editing"
        /><datalist id="printer-models">
          <option v-for="m in ['A1 mini', 'X2D', 'A1', 'P1S', 'P2S', 'X1 Carbon', 'H2D']" :key="m">
            {{ m }}
          </option>
        </datalist></label
      ><label class="field"
        ><span>连接方式</span
        ><select v-model="form.connection">
          <option value="manual">手动维护</option>
          <option value="cloud">云端 · 实验性</option>
          <option value="lan" disabled>LAN 只读 · 待接入</option>
        </select></label
      ><label class="field full"
        ><span>序列号（可选）</span><input v-model="form.serial" maxlength="100" autocomplete="off"
      /></label>
      <div v-if="form.model === 'X2D'" class="callout full">
        会创建左主喷嘴与右辅助喷嘴；AMS / 外置映射由你根据设备实际配置添加，不预设未验证协议。
      </div>
      <div v-if="error" class="error-banner full">{{ error }}</div>
    </form>
    <template #footer
      ><button class="button" @click="open = false">取消</button
      ><button class="button primary" form="printer-form" :disabled="saving">
        保存设备
      </button></template
    ></Modal
  ><Modal
    :open="!!binding"
    title="绑定实体料卷"
    description="保存安装时间，不会自动更改任务或库存重量。"
    @update:open="
      (v) => {
        if (!v) binding = null;
      }
    "
    ><h3>{{ binding?.name }}</h3>
    <div class="field">
      <span id="binding-spool-label">库存料卷</span>
      <SelectRoot
        :model-value="spoolId || 'unbound'"
        @update:model-value="spoolId = !$event || $event === 'unbound' ? '' : String($event)"
      >
        <SelectTrigger
          class="color-filter-trigger binding-spool-trigger"
          aria-labelledby="binding-spool-label"
        >
          <template v-if="selectedSpool">
            <span
              class="color-filter-swatch"
              :style="{ backgroundColor: selectedSpool.product.colorHex }"
              aria-hidden="true"
            />
            <span class="binding-spool-label">
              {{ selectedSpool.product.brand }} {{ selectedSpool.product.material }}
              {{ selectedSpool.product.colorName }} · #{{ shortId(selectedSpool.id) }}
            </span>
          </template>
          <span v-else>{{ spoolId ? '当前料卷不在可选库存中' : '解绑 / 暂无料卷' }}</span>
          <ChevronDown :size="14" aria-hidden="true" />
        </SelectTrigger>
        <SelectPortal>
          <SelectContent
            class="color-filter-options binding-spool-options"
            position="popper"
            :side-offset="6"
          >
            <SelectViewport>
              <SelectItem value="unbound" class="color-filter-option">
                <SelectItemText>解绑 / 暂无料卷</SelectItemText>
                <SelectItemIndicator class="color-filter-check"
                  ><Check :size="14"
                /></SelectItemIndicator>
              </SelectItem>
              <SelectItem
                v-for="spool in bindingSpools"
                :key="spool.id"
                :value="spool.id"
                class="color-filter-option"
              >
                <span
                  class="color-filter-swatch"
                  :style="{ backgroundColor: spool.product.colorHex }"
                  aria-hidden="true"
                />
                <SelectItemText class="binding-spool-label">
                  {{ spool.product.brand }} {{ spool.product.material }}
                  {{ spool.product.colorName }}
                  <small>
                    #{{ shortId(spool.id) }} · {{ grams(spool.remainingMg) }}&nbsp;g{{
                      spool.installed.length ? ' · 已安装' : ''
                    }}
                  </small>
                </SelectItemText>
                <SelectItemIndicator class="color-filter-check"
                  ><Check :size="14"
                /></SelectItemIndicator>
              </SelectItem>
            </SelectViewport>
          </SelectContent>
        </SelectPortal>
      </SelectRoot>
    </div>
    <div v-if="error" class="error-banner">{{ error }}</div>
    <template #footer
      ><button class="button" @click="binding = null">取消</button
      ><button class="button primary" :disabled="saving" @click="bind">保存绑定</button></template
    ></Modal
  ><Modal
    :open="!!slotPrinter"
    title="添加供料来源"
    description="这是你声明的设备配置，不代表已验证的协议自动映射。"
    @update:open="
      (v) => {
        if (!v) slotPrinter = null;
      }
    "
    ><form id="slot-form" class="form-grid" @submit.prevent="addSlot">
      <label class="field full"
        ><span>来源名称 *</span
        ><input
          v-model="slot.name"
          required
          :placeholder="
            slotPrinter?.model === 'A1 mini' ? '例如 外挂料盘' : '例如 AMS 1 · 槽位 1'
          " /></label
      ><label class="field"
        ><span>类型</span
        ><select v-model="slot.kind">
          <option value="ams">AMS</option>
          <option value="ams_lite">AMS lite</option>
          <option value="external">外置料卷</option>
          <option value="unknown">其他 / 待确认</option>
        </select></label
      ><label v-if="slotPrinter?.model !== 'A1 mini'" class="field"
        ><span>手动指定喷嘴</span
        ><select v-model="slot.extruderId">
          <option value="">未确认</option>
          <option v-for="e in slotPrinter?.extruders" :key="e.id" :value="e.id">
            {{ e.name }}
          </option>
        </select></label
      >
      <div v-if="error" class="error-banner full">{{ error }}</div>
    </form>
    <template #footer
      ><button class="button" @click="slotPrinter = null">取消</button
      ><button class="button primary" form="slot-form" :disabled="saving">
        添加来源
      </button></template
    ></Modal
  ><Modal
    :open="!!history"
    title="料卷绑定历史"
    description="记录每一次安装和卸载，保留过去的设备用料信息。"
    drawer
    @update:open="
      (v) => {
        if (!v) history = null;
      }
    "
    ><div v-for="h in history" :key="h.id" class="review-history">
      <strong>{{ h.printerName }} · {{ h.slotName }}</strong>
      <p>#{{ shortId(h.spoolId) }}</p>
      <small
        >安装 {{ date(h.assignedAt) }} →
        {{ h.unassignedAt ? date(h.unassignedAt) : '仍在使用' }}</small
      >
    </div>
    <p v-if="!history?.length" class="muted">暂无绑定记录。</p></Modal
  >
</template>
