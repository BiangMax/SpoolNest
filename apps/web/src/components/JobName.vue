<script setup lang="ts">
import { computed } from 'vue';
import { formatJobDisplayName } from '../../../../packages/shared/src';

const props = defineProps<{ name: string; projectTitle?: string | null }>();
const full = computed(() => formatJobDisplayName(props.name, props.projectTitle));
// 后缀跟随在模型名之后；仅在完整拼接确实以「 [项目名]」结尾时拆分展示（弱化样式）。
const parts = computed(() => {
  const title = (props.projectTitle || '').trim();
  const suffix = title ? ` [${title}]` : '';
  if (suffix && full.value.endsWith(suffix))
    return { base: full.value.slice(0, full.value.length - suffix.length), suffix };
  return { base: full.value, suffix: '' };
});
</script>

<template>
  <strong class="job-name" :title="full"
    >{{ parts.base
    }}<span v-if="parts.suffix" class="job-project-suffix">{{ parts.suffix }}</span></strong
  >
</template>
