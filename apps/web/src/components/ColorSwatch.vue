<script setup lang="ts">
import { computed } from 'vue';
import { normalizeHexColor } from '../lib/color';

const props = defineProps<{ color?: string | null }>();
const normalized = computed(() => normalizeHexColor(props.color));
</script>

<template>
  <span
    class="color-filter-swatch"
    :class="{ 'swatch-missing': !normalized }"
    :style="normalized ? { backgroundColor: normalized } : undefined"
    aria-hidden="true"
  />
</template>
