<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { Archive, RefreshCw, Search, CircleAlert, Clock3 } from 'lucide-vue-next';
import PageHeading from '../components/PageHeading.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import Modal from '../components/Modal.vue';
import JobName from '../components/JobName.vue';
import EmptyState from '../components/EmptyState.vue';
import { useWorkspace } from '../lib/store';
import { api } from '../lib/api';
import { date, grams } from '../lib/format';
import {
  printLabels,
  sourceLabels,
  formatJobDisplayName,
  type PrintArchiveDetail,
  type PrintArchivePage,
  type PrintArchiveRecord,
} from '../../../../packages/shared/src';

const store = useWorkspace();
const search = ref('');
const status = ref('');
const from = ref('');
const to = ref('');
const limit = 25;
const offset = ref(0);
const records = ref<PrintArchiveRecord[]>([]);
const total = ref(0);
const archivedTotal = ref(0);
const loading = ref(false);
const error = ref('');
const detail = ref<PrintArchiveDetail | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;

const activeFilters = computed(() => [
  ...(search.value.trim()
    ? [
        {
          key: 'q',
          label: '搜索：' + search.value.trim(),
          clear: () => {
            search.value = '';
          },
        },
      ]
    : []),
  ...(status.value
    ? [
        {
          key: 'status',
          label: '结果：' + (printLabels[status.value] || status.value),
          clear: () => {
            status.value = '';
          },
        },
      ]
    : []),
  ...(from.value
    ? [
        {
          key: 'from',
          label: '起始 ' + from.value,
          clear: () => {
            from.value = '';
          },
        },
      ]
    : []),
  ...(to.value
    ? [
        {
          key: 'to',
          label: '截止 ' + to.value,
          clear: () => {
            to.value = '';
          },
        },
      ]
    : []),
]);
const rangeStart = computed(() => (total.value ? offset.value + 1 : 0));
const rangeEnd = computed(() => Math.min(offset.value + records.value.length, total.value));

async function loadArchive(resetPage = false) {
  if (resetPage) offset.value = 0;
  controller?.abort();
  const current = new AbortController();
  controller = current;
  loading.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams();
    if (search.value.trim()) params.set('q', search.value.trim());
    if (status.value) params.set('status', status.value);
    if (from.value) params.set('from', from.value);
    if (to.value) params.set('to', to.value);
    params.set('limit', String(limit));
    params.set('offset', String(offset.value));
    const page = await api<PrintArchivePage>('/archive?' + params.toString(), {
      signal: current.signal,
    });
    if (!current.signal.aborted) {
      records.value = page.items;
      total.value = page.total;
      archivedTotal.value = page.archivedTotal;
    }
  } catch (e) {
    if (!current.signal.aborted && (e as Error).name !== 'AbortError')
      error.value = (e as Error).message;
  } finally {
    if (!current.signal.aborted) loading.value = false;
  }
}
watch([search, status, from, to], () => {
  clearTimeout(timer);
  timer = setTimeout(() => void loadArchive(true), 250);
});
onMounted(() => void loadArchive(true));
onUnmounted(() => {
  clearTimeout(timer);
  controller?.abort();
});

function page(direction: -1 | 1) {
  offset.value = Math.max(0, offset.value + direction * limit);
  void loadArchive(false);
}
async function syncNow(resume = false) {
  await store.sync(resume);
  await loadArchive(true);
}
async function openDetail(record: PrintArchiveRecord) {
  try {
    detail.value = await api<PrintArchiveDetail>('/archive/' + record.id);
  } catch (e) {
    store.toast((e as Error).message);
  }
}
function duration(seconds: number | null) {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}
function deviceLabel(record: PrintArchiveRecord) {
  return record.deviceName || record.deviceModel || record.externalDeviceId || '未知设备';
}
function deviceMeta(record: PrintArchiveRecord) {
  return [...new Set([record.deviceModel, record.externalDeviceId].filter(Boolean))].join(' · ');
}
</script>

<template>
  <PageHeading
    title="历史归档"
    description="每次从拓竹云端同步都会先归档原始记录；源端过期也不会丢失。"
  >
    <button class="button" :disabled="loading" @click="loadArchive(false)">
      <RefreshCw :size="16" :class="{ spinning: loading }" />刷新列表
    </button>
    <button
      v-if="store.data?.sync.enabled"
      class="button primary"
      :disabled="store.busy"
      @click="syncNow(false)"
    >
      <RefreshCw :size="16" :class="{ spinning: store.busy }" />同步最新记录
    </button>
    <button
      v-if="store.data?.sync.cursor"
      class="button"
      :disabled="store.busy"
      @click="syncNow(true)"
    >
      继续同步历史
    </button>
  </PageHeading>
  <div v-if="store.data?.sync.error" class="error-banner archive-sync-error" role="alert">
    <CircleAlert :size="16" /><span class="grow"
      >{{ store.data.sync.error
      }}<template v-if="store.data.sync.cursor">
        · 已保存已拉取的归档与分页进度，可继续同步历史</template
      ></span
    ><button
      v-if="store.data.sync.cursor"
      class="button small"
      :disabled="store.busy"
      @click="syncNow(true)"
    >
      继续同步
    </button>
  </div>
  <div class="callout archive-note">
    <Archive :size="17" />
    <span
      >共归档
      <strong>{{ archivedTotal }}</strong>
      条打印记录。归档记录只追加、不覆盖：重复拉取自动去重，完整原始数据保存在服务端数据库中。</span
    >
  </div>
  <div class="panel archive-panel">
    <FilterToolbar :active="activeFilters">
      <template #search>
        <div class="search-field">
          <Search :size="16" /><input
            v-model="search"
            placeholder="搜索任务名称、项目名称、设备、型号、序列号或耗材…"
            aria-label="搜索历史归档"
          />
        </div>
      </template>
      <select v-model="status" aria-label="筛选打印结果">
        <option value="">所有结果</option>
        <option v-for="(label, key) in printLabels" :key="key" :value="key">{{ label }}</option>
      </select>
      <div class="date-range">
        <input v-model="from" type="date" aria-label="开始日期" />
        <span>至</span>
        <input v-model="to" type="date" aria-label="结束日期" />
      </div>
    </FilterToolbar>
    <div v-if="error" class="error-banner" role="alert">{{ error }}</div>
    <div v-if="records.length" class="table-scroll">
      <table class="jobs-table archive-table">
        <thead>
          <tr>
            <th>打印任务</th>
            <th>打印时间</th>
            <th>设备</th>
            <th>耗材 / 报告用量</th>
            <th>耗时</th>
            <th>结果</th>
            <th class="align-right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="record in records" :key="record.id">
            <td data-label="打印任务">
              <button class="job-name-button archive-name" @click="openDetail(record)">
                <div>
                  <JobName :name="record.taskName" :project-title="record.projectTitle" />
                  <small
                    >{{ sourceLabels[record.source] || record.source
                    }}<template v-if="record.externalId">
                      · #{{ record.externalId }}</template
                    ></small
                  >
                </div>
              </button>
            </td>
            <td data-label="打印时间">
              <strong>{{ date(record.startedAt, store.data?.settings.timezone) }}</strong>
              <small v-if="record.finishedAt"
                >结束 {{ date(record.finishedAt, store.data?.settings.timezone) }}</small
              >
            </td>
            <td data-label="设备">
              <strong>{{ deviceLabel(record) }}</strong>
              <small v-if="deviceMeta(record)">{{ deviceMeta(record) }}</small>
            </td>
            <td data-label="耗材 / 报告用量">
              <div v-if="record.materials.length" class="inline-meta">
                <span
                  v-for="(material, index) in record.materials"
                  :key="index"
                  class="color-dot"
                  :style="{ background: material.colorHex || '#bbb' }"
                  :title="material.material || '未知材质'"
                /><strong>{{
                  record.totalMg !== null ? grams(record.totalMg) + ' g' : '用量未知'
                }}</strong>
              </div>
              <strong v-else>{{
                record.totalMg !== null ? grams(record.totalMg) + ' g' : '用量未知'
              }}</strong>
              <small>{{
                record.materials.length
                  ? [...new Set(record.materials.map((m) => m.material || '未知材质'))].join(' / ')
                  : '材质未记录'
              }}</small>
            </td>
            <td data-label="耗时">
              <strong>{{ duration(record.durationSeconds) }}</strong>
            </td>
            <td data-label="结果">
              <span
                class="badge"
                :class="
                  record.printStatus === 'completed'
                    ? 'success'
                    : record.printStatus === 'failed'
                      ? 'danger'
                      : 'neutral'
                "
                >{{ printLabels[record.printStatus] || record.printStatus }}</span
              >
            </td>
            <td class="align-right">
              <button class="button small" @click="openDetail(record)">详情</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <EmptyState
      v-else-if="!loading"
      :icon="Archive"
      :title="archivedTotal ? '没有符合条件的归档记录' : '还没有归档记录'"
      :description="
        archivedTotal
          ? '调整搜索关键词、结果或日期范围重试。'
          : '在拓竹云端连接中同步任务后，拉取到的记录会立即保存在这里。'
      "
    />
    <div v-else class="archive-loading" role="status"><Clock3 :size="16" />正在读取归档记录…</div>
    <div class="table-footer archive-footer">
      <span
        >第 {{ rangeStart }}–{{ rangeEnd }} 条，共 {{ total }} 条（归档总数
        {{ archivedTotal }}）<span>归档只追加，不覆盖已有记录</span></span
      >
      <div class="archive-pager">
        <button class="button small" :disabled="offset === 0 || loading" @click="page(-1)">
          上一页
        </button>
        <button class="button small" :disabled="rangeEnd >= total || loading" @click="page(1)">
          下一页
        </button>
      </div>
    </div>
  </div>
  <Modal
    :open="!!detail"
    title="归档记录详情"
    description="已保存的关键字段与完整原始信息。"
    drawer
    @update:open="
      (v) => {
        if (!v) detail = null;
      }
    "
  >
    <template v-if="detail">
      <h2 :title="formatJobDisplayName(detail.taskName, detail.projectTitle)">
        {{ formatJobDisplayName(detail.taskName, detail.projectTitle) }}
      </h2>
      <p class="muted">
        {{ deviceLabel(detail) }} · {{ printLabels[detail.printStatus] || detail.printStatus }}
      </p>
      <div class="detail-meta archive-detail-meta">
        <span
          >打印时间<strong>{{
            date(detail.startedAt, store.data?.settings.timezone)
          }}</strong></span
        >
        <span
          >结束时间<strong>{{
            date(detail.finishedAt, store.data?.settings.timezone)
          }}</strong></span
        >
        <span
          >耗时<strong>{{ duration(detail.durationSeconds) }}</strong></span
        >
        <span
          >设备<strong>{{ detail.deviceName || detail.deviceModel || '未知设备' }}</strong></span
        >
        <span
          >型号<strong>{{ detail.deviceModel || '—' }}</strong></span
        >
        <span
          >序列号<strong>{{ detail.externalDeviceId || '—' }}</strong></span
        >
        <span
          >任务 ID<strong>{{ detail.externalId || '—' }}</strong></span
        >
        <span
          >归档时间<strong>{{
            date(detail.fetchedAt, store.data?.settings.timezone)
          }}</strong></span
        >
      </div>
      <div class="form-section-title">耗材</div>
      <div v-for="(material, index) in detail.materials" :key="index" class="detail-material">
        <span class="color-dot" :style="{ background: material.colorHex || '#bbb' }" />
        <strong>{{ material.material || '材质未知' }}</strong>
        <span>{{
          material.suggestedMg === null ? '重量未知' : grams(material.suggestedMg) + 'g'
        }}</span>
        <small>{{ material.sourceSlot || '槽位未知' }}</small>
      </div>
      <p v-if="!detail.materials.length" class="muted">该记录未包含耗材明细。</p>
      <div class="form-section-title">完整原始信息</div>
      <pre class="archive-raw">{{ JSON.stringify(detail.raw, null, 2) }}</pre>
    </template>
  </Modal>
</template>
