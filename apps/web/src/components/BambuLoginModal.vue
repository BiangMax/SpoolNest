<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  LogIn,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-vue-next';
import Modal from './Modal.vue';
import { api, json } from '../lib/api';
import { useWorkspace } from '../lib/store';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const store = useWorkspace();
const phone = ref('');
const code = ref('');
const ack = ref(false);
const error = ref('');
const notice = ref('');
const sending = ref(false);
const verifying = ref(false);
const sent = ref(false);
const cooldown = ref(0);
const codeInput = ref<HTMLInputElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

function clearTimer() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
function startCooldown(seconds = 60) {
  clearTimer();
  cooldown.value = seconds;
  timer = setInterval(() => {
    cooldown.value -= 1;
    if (cooldown.value <= 0) {
      cooldown.value = 0;
      clearTimer();
    }
  }, 1000);
}
function normalizedPhone() {
  let value = phone.value.replace(/[\s-]/g, '');
  if (value.startsWith('+86')) value = value.slice(3);
  else if (/^86\d{11}$/.test(value)) value = value.slice(2);
  return value;
}
const phoneValid = computed(() => /^1[3-9]\d{9}$/.test(normalizedPhone()));
const codeValid = computed(() => /^\d{6}$/.test(code.value.trim()));
const maskedPhone = computed(() => {
  const value = normalizedPhone();
  return value.length >= 7 ? `${value.slice(0, 3)}****${value.slice(-4)}` : value;
});
const sendLabel = computed(() => {
  if (sending.value) return '发送中…';
  if (cooldown.value > 0) return `重新获取 (${cooldown.value}s)`;
  return sent.value ? '重新获取验证码' : '获取验证码';
});

watch(
  () => props.open,
  (open) => {
    clearTimer();
    sending.value = false;
    verifying.value = false;
    error.value = '';
    notice.value = '';
    ack.value = false;
    sent.value = false;
    cooldown.value = 0;
    code.value = '';
    if (open) phone.value = '';
  },
);
onUnmounted(clearTimer);

async function sendCode() {
  if (sending.value || cooldown.value > 0) return;
  error.value = '';
  notice.value = '';
  if (!ack.value) {
    error.value = '请先阅读并勾选了解实验性接口风险';
    return;
  }
  if (!phoneValid.value) {
    error.value = '请输入正确的 11 位中国区手机号';
    return;
  }
  sending.value = true;
  try {
    const result = await api<{ sent: boolean; phoneMasked: string }>(
      '/integration/login/sms',
      json('POST', { phone: normalizedPhone(), acknowledgeExperimental: true }),
    );
    sent.value = true;
    code.value = '';
    notice.value = `验证码已发送至 ${result.phoneMasked}，请查看手机短信并尽快输入。`;
    startCooldown(60);
    await nextTick();
    codeInput.value?.focus();
  } catch (e) {
    error.value = (e as Error).message || '验证码发送失败，请稍后重试';
  } finally {
    sending.value = false;
  }
}

async function verify() {
  if (verifying.value) return;
  error.value = '';
  notice.value = '';
  if (!ack.value) {
    error.value = '请先阅读并勾选了解实验性接口风险';
    return;
  }
  if (!phoneValid.value) {
    error.value = '请输入正确的 11 位中国区手机号';
    return;
  }
  if (!codeValid.value) {
    error.value = '请输入 6 位数字验证码';
    return;
  }
  verifying.value = true;
  try {
    await api(
      '/integration/login/verify',
      json('POST', {
        phone: normalizedPhone(),
        code: code.value.trim(),
        acknowledgeExperimental: true,
      }),
    );
    await store.load();
    store.toast('已登录拓竹账号，云端读取已启用');
    emit('update:open', false);
  } catch (e) {
    const message = (e as Error).message || '登录请求失败，请稍后重试';
    error.value = message;
    if (message.includes('过期')) {
      clearTimer();
      cooldown.value = 0;
    }
    if (message.includes('错误')) {
      await nextTick();
      codeInput.value?.select();
    }
  } finally {
    verifying.value = false;
  }
}

function onCodeInput(event: Event) {
  const input = event.target as HTMLInputElement;
  code.value = input.value.replace(/\D/g, '').slice(0, 6);
}
</script>

<template>
  <Modal
    :open="open"
    title="登录拓竹账号"
    description="使用中国区拓竹账号的手机短信验证码登录，仅用于读取设备状态与打印记录。"
    @update:open="emit('update:open', $event)"
  >
    <div class="callout warning">
      <AlertTriangle :size="18" />
      <p>
        这是非公开社区接口，可能变更、拒绝请求或失效。验证码通过后， SpoolNest
        仅使用登录令牌只读获取你的设备状态、任务与云端库存，不发送任何打印控制指令。
      </p>
    </div>
    <label class="checkbox-label">
      <input v-model="ack" type="checkbox" />
      我了解非公开接口风险，授权 SpoolNest 使用我的拓竹账号只读获取数据。
    </label>
    <div class="login-form">
      <label class="field">
        <span>手机号 <small>中国区拓竹账号绑定的手机号</small></span>
        <div class="login-phone-row">
          <input
            v-model="phone"
            type="tel"
            inputmode="tel"
            maxlength="20"
            autocomplete="tel"
            placeholder="例如 13800138000"
            @keyup.enter="sendCode"
          />
          <button
            type="button"
            class="button"
            :disabled="sending || cooldown > 0"
            @click="sendCode"
          >
            <RefreshCw v-if="sending" :size="14" class="spinning" />
            <Smartphone v-else :size="14" />
            {{ sendLabel }}
          </button>
        </div>
      </label>
      <label class="field">
        <span>短信验证码 <small>6 位数字</small></span>
        <div class="login-code-row">
          <input
            ref="codeInput"
            :value="code"
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            maxlength="6"
            autocomplete="one-time-code"
            placeholder="请输入收到的验证码"
            @input="onCodeInput"
            @keyup.enter="verify"
          />
        </div>
      </label>
    </div>
    <p v-if="notice" class="login-notice" role="status"><CheckCircle2 :size="15" />{{ notice }}</p>
    <div v-if="error" class="error-banner login-error" role="alert">
      <KeyRound :size="15" />{{ error }}
    </div>
    <p class="login-security">
      <ShieldCheck :size="14" />
      验证码仅用于本次登录，SpoolNest 不保存账号密码；登录令牌仅保存在服务端，不会返回给网页。
    </p>
    <template #footer>
      <button class="button" :disabled="verifying || sending" @click="emit('update:open', false)">
        取消
      </button>
      <button class="button primary" :disabled="verifying || sending" @click="verify">
        <LogIn :size="16" />{{ verifying ? '正在验证…' : '验证并登录' }}
      </button>
    </template>
  </Modal>
</template>
