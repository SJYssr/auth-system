<template>
  <section class="lookup">
    <h1>订单查询与售后</h1>
    <p>输入下单时保存的订单号和查询密钥。提交后没收到订单号时，可改用预存编号。</p>
    <form @submit.prevent="lookup" class="lookup-form">
      <label>订单号或预存编号
        <el-input v-model.trim="number" placeholder="输入订单号或预存编号" autocomplete="off" maxlength="64" />
      </label>
      <label>查询密钥
        <el-input v-model.trim="key" type="password" show-password autocomplete="off" placeholder="64 位查询密钥" maxlength="64" />
      </label>
      <el-button type="primary" native-type="submit" :loading="loading">查询订单</el-button>
    </form>
    <OrderReceipt v-if="order" :order="order" :credentials="credentials" @update="order = $event" />
    <router-link v-else to="/products">返回产品中心</router-link>
  </section>
</template>
<script setup>
import { ref, watch } from 'vue'
import request from '@/utils/request'
import OrderReceipt from './OrderReceipt.vue'

const number = ref('')
const key = ref('')
const order = ref(null)
const credentials = ref(null)
const loading = ref(false)
let generation = 0
watch([number, key], () => { generation++; order.value = credentials.value = null })
async function lookup() {
  if (loading.value) return
  if (!number.value || !/^[a-f0-9]{64}$/.test(key.value)) return ElMessage.warning('请核对订单号和 64 位查询密钥')
  loading.value = true
  order.value = null
  const current = ++generation
  const query = {
    ...(number.value.toUpperCase().startsWith('ORD') ? { order_no: number.value.toUpperCase() } : { checkout_id: number.value }),
    buyer_key: key.value
  }
  try {
    const { data } = await request.post('/public/store/lookup', query)
    if (current !== generation) return
    credentials.value = { order_no: data.order_no, buyer_key: query.buyer_key }
    order.value = data
  } catch (error) {
    ElMessage.error(error.message)
  } finally { loading.value = false }
}
</script>
<style scoped>
.lookup { width: min(840px, calc(100% - 32px)); margin: 48px auto; color: #16263e; min-height: 50vh; }
h1 { font-size: 26px; margin-bottom: 10px; }
p { color: #526279; line-height: 1.75; font-size: 14px; }
.lookup-form { margin: 24px 0; padding: 22px; background: white; border: 1px solid #e1e8f0; border-radius: 12px; display: grid; gap: 14px; grid-template-columns: 1fr 1fr auto; align-items: end; }
label { display: grid; gap: 8px; font-size: 14px; min-width: 0; }
a { font-size: 14px; text-decoration: none; color: #2563eb; }
@media (max-width: 680px) { .lookup-form { grid-template-columns: minmax(0,1fr); padding: 16px; } }
</style>
