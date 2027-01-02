<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Archive, History, RotateCcw, ShieldAlert } from 'lucide-vue-next';
import Modal from './Modal.vue';
import { api } from '../lib/api';
import { useWorkspace } from '../lib/store';
import { date, grams } from '../lib/format';
import { formatSpoolFieldValue, spoolFieldLabel } from '../lib/spool-change';
import type {
  SpoolBackupPreview,
  SpoolBackupSummary,
  SpoolRestoreResult,
} from '../../../../packages/shared/src';

const store = useWorkspace();
const backups = ref<SpoolBackupSummary[]>([]);
const loading = ref(false);
const creating = ref(false);
const error = ref('');
const preview = ref<SpoolBackupPreview | null>(null);
const previewLoading = ref('');
const previewError = ref('');
const conflictMode = ref<'abort' | 'skip' | 'override'>('abort');
const confirmChecked = ref(false);
const confirmText = ref('');
const restoring = ref(false);
const restoreError = ref('');
const result = ref<SpoolRestoreResult | null>(null);
const deleteTarget = ref<SpoolBackupSummary | null>(null);
const deleting = ref(false);
const deleteError = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    backups.value = await api<SpoolBackupSummary[]>('/spool-backups');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function createBackup() {
  creating.value = true;
  error.value = '';
  try {
    const backup = await api<SpoolBackupSummary>('/spool-backups', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    backups.value = [backup, ...backups.value];
    store.toast(`已备份 ${backup.spoolCount} 卷耗材当前状态`);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    creating.value = false;
  }
}

async function openPreview(backup: SpoolBackupSummary) {
  previewLoading.value = backup.id;
  previewError.value = '';
  restoreError.value = '';
  result.value = null;
  try {
    const data = await api<SpoolBackupPreview>(`/spool-backups/${backup.id}/preview`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    preview.value = data;
    conflictMode.value = 'abort';
    confirmChecked.value = false;
    confirmText.value = '';
  } catch (e) {
    previewError.value = (e as Error).message;
    store.toast((e as Error).message);
  } finally {
    previewLoading.value = '';
  }
}

function closePreview() {
  if (restoring.value) return;
  preview.value = null;
  restoreError.value = '';
  result.value = null;
}

const needsTypedConfirm = computed(
  () =>
    !!preview.value &&
    (preview.value.changes.length >= 10 || preview.value.totalAbsDeltaMg >= 500000),
);
const effectiveRestoreCount = computed(() => {
  if (!preview.value) return 0;
  const missing =
    conflictMode.value === 'override'
      ? preview.value.conflicts.filter((c) => c.reason === 'missing').length
      : 0;
  return preview.value.changes.length + missing;
});
const conflictBlocked = computed(
  () => !!preview.value?.conflicts.length && conflictMode.value === 'abort',
);
const canRestore = computed(
  () =>
    !!preview.value &&
    !restoring.value &&
    effectiveRestoreCount.value > 0 &&
    !conflictBlocked.value &&
    (needsTypedConfirm.value ? confirmText.value.trim() === '恢复' : confirmChecked.value),
);
const changedAfterBackupCount = computed(
  () => preview.value?.changes.filter((c) => c.changedAfterBackup).length ?? 0,
);

async function restore() {
  if (!preview.value || !canRestore.value) return;
  restoring.value = true;
  restoreError.value = '';
  try {
    const data = await api<SpoolRestoreResult>(`/spool-backups/${preview.value.backupId}/restore`, {
      method: 'POST',
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        previewToken: preview.value.previewToken,
        conflictMode: conflictMode.value,
      }),
    });
    result.value = data;
    await Promise.all([load(), store.load()]);
    store.toast(`已从备份恢复 ${data.restoredCount} 卷耗材`);
  } catch (e) {
    restoreError.value = (e as Error).message;
  } finally {
    restoring.value = false;
  }
}

async function removeBackup() {
  if (!deleteTarget.value) return;
  deleting.value = true;
  deleteError.value = '';
  try {
    await api(`/spool-backups/${deleteTarget.value.id}`, { method: 'DELETE' });
    backups.value = backups.value.filter((b) => b.id !== deleteTarget.value!.id);
    deleteTarget.value = null;
    store.toast('备份已删除');
  } catch (e) {
    deleteError.value = (e as Error).message;
  } finally {
    deleting.value = false;
  }
}
</script>
<template>
  <div class="spool-backups">
    <div class="settings-row">
      <div>
        <strong>耗材状态快照</strong>
        <p>
          一键备份全部
          {{ store.spools.length }}
          卷耗材的当前状态（余量、状态、位置、备注与规格）；可按备份时间点恢复，不影响打印任务、设备与核对流水。
        </p>
      </div>
      <button class="button" :disabled="creating || loading" @click="createBackup">
        <Archive :size="16" />{{ creating ? '正在备份…' : '备份当前全部耗材' }}
      </button>
    </div>
    <div v-if="error" class="error-banner" role="alert">{{ error }}</div>
    <div v-if="previewError" class="error-banner" role="alert">{{ previewError }}</div>
    <p v-if="loading && !backups.length" class="muted backup-empty">正在加载备份…</p>
    <p v-else-if="!backups.length" class="muted backup-empty">
      还没有备份。点击上方按钮即可创建第一份全部耗材的状态快照。
    </p>
    <div v-else class="spool-backup-list">
      <article v-for="b in backups" :key="b.id" class="spool-backup-row">
        <div class="spool-backup-info">
          <div class="spool-backup-title">
            <strong>{{ b.label }}</strong>
            <span class="badge" :class="b.kind === 'auto_pre_restore' ? 'neutral' : 'success'">{{
              b.kind === 'auto_pre_restore' ? '恢复前自动备份' : '手动备份'
            }}</span>
          </div>
          <small
            >{{ date(b.createdAt, store.data?.settings.timezone) }} · {{ b.spoolCount }} 卷（在库
            {{ b.activeCount }}）· 总余量 {{ grams(b.totalRemainingMg) }} g</small
          >
          <small v-if="b.note">{{ b.note }}</small>
        </div>
        <div class="actions">
          <button class="button" :disabled="!!previewLoading || restoring" @click="openPreview(b)">
            <History :size="15" />{{ previewLoading === b.id ? '预览中…' : '预览并恢复' }}
          </button>
          <button
            v-if="b.kind === 'manual'"
            class="button"
            @click="
              deleteTarget = b;
              deleteError = '';
            "
          >
            删除
          </button>
        </div>
      </article>
    </div>
    <p class="help-text">
      恢复只改动备份内料卷的库存字段（余量、状态、位置、备注与规格），备份后新增的料卷保持不动，云端关联不会被改写；恢复前会自动创建一份“恢复前自动备份”，误恢复时可再恢复回来。
    </p>

    <Modal
      :open="!!preview"
      :title="result ? '恢复完成' : `恢复预览：${preview?.label || ''}`"
      :description="
        result
          ? '已按备份时间点更新本地库存，并写入库存流水与更改记录。'
          : '确认将哪些料卷恢复到该备份时间点的状态。'
      "
      drawer
      wide
      @update:open="
        (v) => {
          if (!v) closePreview();
        }
      "
    >
      <template v-if="preview && result">
        <div class="backup-result-summary">
          <span class="badge success">已恢复 {{ result.restoredCount }} 卷</span>
          <span v-if="result.skippedCount" class="badge warning"
            >跳过 {{ result.skippedCount }} 卷</span
          >
        </div>
        <div v-if="result.restored.length" class="backup-change-list">
          <article v-for="r in result.restored" :key="r.spoolId">
            <strong>{{ r.label }}</strong>
            <small v-if="r.deltaMg !== null">
              余量变化 {{ r.deltaMg > 0 ? '+' : '' }}{{ grams(r.deltaMg) }} g
            </small>
          </article>
        </div>
        <div v-if="result.skipped.length" class="backup-conflict-list">
          <h3>已跳过</h3>
          <p v-for="s in result.skipped" :key="s.spoolId">
            <strong>{{ s.label }}</strong>：{{ s.reason }}
          </p>
        </div>
        <p v-if="result.autoBackupId" class="privacy-line">
          <ShieldAlert :size="14" />恢复前的状态已自动保存为备份，可在列表中找到并恢复回来。
        </p>
      </template>
      <template v-else-if="preview">
        <div class="backup-preview-stats">
          <span
            ><strong>{{ preview.changes.length }}</strong> 卷将恢复</span
          >
          <span
            ><strong>{{ preview.unchangedCount }}</strong> 卷无变化</span
          >
          <span
            ><strong>{{ preview.newSpoolCount }}</strong> 卷为备份后新增（保持不变）</span
          >
          <span v-if="preview.conflicts.length"
            ><strong>{{ preview.conflicts.length }}</strong> 项冲突</span
          >
        </div>
        <p class="muted backup-preview-meta">
          备份时间 {{ date(preview.createdAt, store.data?.settings.timezone) }} · 共
          {{ preview.backupSpoolCount }} 卷
          <template v-if="changedAfterBackupCount">
            · 其中 {{ changedAfterBackupCount }} 卷在备份后发生过修改，将被恢复为备份中的值
          </template>
        </p>
        <div v-if="!preview.changes.length && !preview.conflicts.length" class="callout">
          <p>当前库存状态与该备份一致，无需恢复。</p>
        </div>
        <div v-if="preview.changes.length" class="backup-change-list">
          <article v-for="c in preview.changes" :key="c.spoolId">
            <div class="backup-change-head">
              <strong>{{ c.label }}</strong>
              <span v-if="c.changedAfterBackup" class="badge warning">备份后已修改</span>
            </div>
            <div v-for="f in c.changes" :key="f.field" class="backup-change-field">
              <span>{{ f.label }}</span>
              <small
                >{{ formatSpoolFieldValue(f.field, f.before) }} →
                <strong>{{ formatSpoolFieldValue(f.field, f.after) }}</strong></small
              >
            </div>
          </article>
        </div>
        <div v-if="preview.conflicts.length" class="backup-conflict-list">
          <h3><ShieldAlert :size="15" />冲突项</h3>
          <p v-for="c in preview.conflicts" :key="c.spoolId">
            <strong>{{ c.label }}</strong>：{{ c.message }}
          </p>
          <div class="backup-conflict-modes">
            <label
              ><input
                v-model="conflictMode"
                type="radio"
                value="abort"
              />存在冲突时不恢复（推荐）</label
            ><label
              ><input
                v-model="conflictMode"
                type="radio"
                value="skip"
              />跳过冲突卷，仅恢复其余卷</label
            ><label
              ><input
                v-model="conflictMode"
                type="radio"
                value="override"
              />覆盖冲突项（缺失料卷按备份重建；仍安装的归档冲突会跳过）</label
            >
          </div>
        </div>
        <label class="checkbox-label backup-confirm-check">
          <input
            v-model="confirmChecked"
            type="checkbox"
          />我已确认将上述料卷恢复到该备份时间点的状态；恢复前会自动生成一份“恢复前自动备份”。
        </label>
        <label v-if="needsTypedConfirm" class="field backup-typed-confirm">
          <span>涉及 {{ preview.changes.length }} 卷或重量变化较大，请输入“恢复”以确认</span>
          <input v-model="confirmText" type="text" placeholder="恢复" autocomplete="off" />
        </label>
        <div v-if="restoreError" class="error-banner" role="alert">{{ restoreError }}</div>
      </template>
      <template #footer>
        <template v-if="result">
          <button class="button primary" @click="closePreview">完成</button>
        </template>
        <template v-else>
          <button class="button" :disabled="restoring" @click="closePreview">取消</button>
          <button
            class="button primary backup-restore-confirm"
            :disabled="!canRestore"
            @click="restore"
          >
            <RotateCcw :size="15" />{{
              restoring ? '正在恢复…' : `确认恢复 ${effectiveRestoreCount} 卷`
            }}
          </button>
        </template>
      </template>
    </Modal>

    <Modal
      :open="!!deleteTarget"
      title="删除这份备份？"
      description="删除后无法从该时间点恢复。已写入的库存流水与更改记录不受影响。"
      @update:open="
        (v) => {
          if (!v && !deleting) {
            deleteTarget = null;
            deleteError = '';
          }
        }
      "
    >
      <p v-if="deleteTarget">{{ deleteTarget.label }}</p>
      <div v-if="deleteError" class="error-banner">{{ deleteError }}</div>
      <template #footer>
        <button class="button" :disabled="deleting" @click="deleteTarget = null">取消</button>
        <button class="button primary" :disabled="deleting" @click="removeBackup">
          {{ deleting ? '删除中…' : '确认删除' }}
        </button>
      </template>
    </Modal>
  </div>
</template>
