<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { CheckCircle2, Clock3, ShieldAlert } from 'lucide-vue-next';
import { formatRemainingDuration, sessionProgress, sessionTone } from '../lib/session';

const props = withDefaults(
  defineProps<{
    loggedIn: boolean;
    expired?: boolean;
    phoneMasked?: string;
    loggedInAt?: string | null;
    expiresAt?: string | null;
    timezone?: string;
  }>(),
  {
    expired: false,
    phoneMasked: '',
    loggedInAt: null,
    expiresAt: null,
    timezone: 'Asia/Shanghai',
  },
);

const now = ref(Date.now());
const timer = setInterval(() => {
  now.value = Date.now();
}, 1000);
onUnmounted(() => clearInterval(timer));

const progress = computed(() =>
  sessionProgress({
    loggedIn: props.loggedIn,
    expired: props.expired,
    loggedInAt: props.loggedInAt,
    expiresAt: props.expiresAt,
    now: now.value,
  }),
);
const tone = computed(() => sessionTone(progress.value));
const toneClass = computed(() => `is-${tone.value}`);
const isExpired = computed(() => progress.value.expired);
const hasExpiry = computed(() => progress.value.hasExpiry);
const remainingText = computed(() =>
  progress.value.remainingMs === null ? '' : formatRemainingDuration(progress.value.remainingMs),
);
const percentText = computed(() => `剩余 ${Math.round(progress.value.percent)}%`);
const stateText = computed(() =>
  isExpired.value ? '已失效' : hasExpiry.value ? percentText.value : '长期有效',
);

function formatTime(value: string | null | undefined) {
  if (!value) return '';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: props.timezone || 'Asia/Shanghai',
    }).format(new Date(ms));
  } catch {
    return '';
  }
}
const loginText = computed(() => formatTime(props.loggedInAt));
const expireText = computed(() => formatTime(props.expiresAt));
</script>
<template>
  <div class="session-validity" :class="toneClass">
    <div class="session-validity-head">
      <span class="session-validity-icon" aria-hidden="true">
        <ShieldAlert v-if="isExpired" :size="16" />
        <Clock3 v-else-if="tone === 'warning'" :size="16" />
        <CheckCircle2 v-else :size="16" />
      </span>
      <div class="session-validity-title">
        <strong v-if="isExpired">登录状态已失效</strong>
        <strong v-else
          >已登录拓竹账号<span v-if="phoneMasked" class="session-validity-phone">{{
            phoneMasked
          }}</span></strong
        >
        <small v-if="isExpired">请重新登录拓竹账号以恢复云端同步</small>
        <small v-else-if="loginText">登录于 {{ loginText }}</small>
        <small v-else-if="!hasExpiry">拓竹未返回到期时间，当前按有效处理</small>
      </div>
      <span class="session-validity-state">{{ stateText }}</span>
    </div>
    <div
      class="session-validity-track"
      role="progressbar"
      aria-label="剩余登录有效期"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="Math.round(progress.percent)"
      :aria-valuetext="isExpired ? '已失效' : percentText"
    >
      <i :style="{ width: `${progress.percent.toFixed(2)}%` }" />
    </div>
    <div class="session-validity-meta">
      <template v-if="isExpired">
        <span><strong>已失效</strong></span>
        <span v-if="expireText">到期时间 {{ expireText }}</span>
      </template>
      <template v-else-if="hasExpiry">
        <span
          >剩余 <strong>{{ remainingText }}</strong></span
        >
        <span>有效期至 {{ expireText }}</span>
      </template>
      <template v-else>
        <span>未设置到期时间</span>
      </template>
    </div>
  </div>
</template>
