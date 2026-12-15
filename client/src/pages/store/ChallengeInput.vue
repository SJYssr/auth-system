<template>
  <div class="challenge-input">
    <el-input v-model.trim="code" placeholder="图形验证码" maxlength="5" autocomplete="off" />
    <button type="button" @click="refresh" aria-label="刷新验证码" :disabled="loading">
      <img v-if="image" :src="image" alt="图形验证码" />
      <span v-else>{{ loading ? '正在加载' : '点击重试' }}</span>
    </button>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import request from '@/utils/request'

const loading = ref(false)
const code = ref('')
const key = ref('')
const image = ref('')

async function refresh() {
  loading.value = true
  key.value = image.value = code.value = ''
  try {
    const { data } = await request.get('/public/captcha')
    key.value = data.key
    image.value = data.image
  } catch {
    ElMessage.error('验证码加载失败，请刷新验证码')
  } finally {
    loading.value = false
  }
}
function payload() {
  if (!code.value || !key.value) throw new Error('请填写图形验证码')
  return { captcha_code: code.value, captcha_key: key.value }
}
defineExpose({ refresh, payload })
onMounted(refresh)
</script>

<style scoped>
.challenge-input { display: flex; gap: 12px; align-items: center; }
button { color: #2563eb; width: 112px; height: 38px; border: 1px solid #e2e8f0; border-radius: 6px; padding: 0; background: white; flex: none; cursor: pointer; overflow: hidden; }
img { display: block; width: 100%; height: 100%; }
</style>
