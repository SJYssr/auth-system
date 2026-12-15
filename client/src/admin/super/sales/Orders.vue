<template>
  <div>
    <div class="toolbar">
      <div class="filters">
        <el-input v-model.trim="filters.order_no" style="width: 235px" placeholder="输入完整订单号" clearable @clear="load(1)" @keyup.enter="load(1)" />
        <el-select v-model="filters.status" placeholder="全部状态" clearable style="width:135px" @change="load(1)">
          <el-option v-for="s in ['pending','fulfilled','expired','cancelled','refunded','paid']" :key="s" :label="states[s]" :value="s" />
        </el-select>
        <el-button @click="load(1)" :loading="busy">查询</el-button>
      </div>
      <el-button type="primary" v-if="store.can('order:create') && store.can('license:view')" @click="start">新建人工订单</el-button>
    </div>
    <el-table :data="rows" v-loading="busy" empty-text="暂无符合条件的订单">
      <el-table-column label="订单号 / 应用" min-width="265">
        <template #default="{ row }">
          <el-button type="primary" link @click="emit('detail', row.id)">{{ row.order_no }}</el-button>
          <div class="secondary">{{ row.app_name }} · {{ row.created_by ? '人工建单' : row.policy_snapshot ? '买家下单' : '历史订单' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="商品" min-width="190">
        <template #default="{ row }">{{ row.product_name }} × {{ row.quantity }}<div class="secondary">{{ row.policy_snapshot?.plan_name || '未记录方案' }}</div></template>
      </el-table-column>
      <el-table-column label="金额" min-width="115">
        <template #default="{ row }"><span class="money">{{ price(row.amount) }}</span></template>
      </el-table-column>
      <el-table-column label="进度" min-width="100">
        <template #default="{ row }"><el-tag :type="tone(row.effective_status)">{{ states[row.effective_status] }}</el-tag></template>
      </el-table-column>
      <el-table-column label="下单时间" min-width="195">
        <template #default="{ row }">{{ formatDateTime(row.created_at) }}</template>
      </el-table-column>
      <el-table-column label="操作" width="108" fixed="right">
        <template #default="{ row }"><el-button link type="primary" @click="emit('detail', row.id)">
          {{ row.effective_status === 'pending' && store.can('order:fulfill') ? '核销与交付' : '查看详情' }}
        </el-button></template>
      </el-table-column>
    </el-table>
    <el-pagination :current-page="page" :page-size="pageSize" :total="total" layout="total, prev, pager, next" @current-change="load" />

    <el-dialog v-model="visible" title="新建人工订单" width="min(470px, 94vw)" append-to-body :close-on-click-modal="false">
      <el-form label-position="top">
        <el-form-item label="商品" required>
          <el-select v-model="form.product_id" filterable placeholder="选择已上架商品">
            <el-option v-for="p in products" :key="p.id" :label="p.app_name + ' / ' + p.name + ' · ' + price(p.price)" :value="p.id" :disabled="!p.quote" />
          </el-select>
        </el-form-item>
        <el-form-item label="购买数量" required><el-input-number v-model="form.quantity" :min="1" :max="100" :precision="0" /></el-form-item>
        <el-form-item label="客户邮箱（选填）"><el-input v-model.trim="form.customer_email" placeholder="供后续人工联系，不自动发送卡号" maxlength="100" /></el-form-item>
        <el-alert type="info" :closable="false" :title="selected ? selected.plan_name + ' · ' + cost(selected.price, form.quantity) + '，库存保留 30 分钟' : '请先在方案与商品中设置商品'" />
      </el-form>
      <template #footer><el-button @click="visible=false">返回</el-button><el-button type="primary" :disabled="!selected || !form.quantity" :loading="saving" @click="submit">创建订单</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup>
import { ref, computed } from 'vue'
import { useAppStore } from '@/stores/modules/app'
import { formatDateTime } from '@/utils/datetime'
import { price, cost, states, tone } from '@/utils/commerce'
import { requestId } from '@/utils/requestId'
import request from '@/utils/request'
import { useSalesPage, allRows } from './useSalesPage'

const props = defineProps({ appId: Number, revision: Number })
const emit = defineEmits(['detail'])
const store = useAppStore()
const { rows, filters, busy, page, pageSize, total, load } = useSalesPage('orders', props)
const visible = ref(false)
const saving = ref(false)
const form = ref({})
const products = ref([])
const selected = computed(() => products.value.find(p => p.id === form.value.product_id))
async function start() {
  try {
    products.value = (await allRows('products', { app_id: props.appId })).filter(p => p.quote)
    form.value = { product_id: products.value.length === 1 ? products.value[0].id : null,
      quantity: 1, customer_email: '', request_id: requestId() }
    visible.value = true
  } catch (e) { ElMessage.error(e.message) }
}
async function submit() {
  if (saving.value) return
  saving.value = true
  try {
    const { data } = await request.post('/admin/orders', { ...form.value, quote: selected.value.quote })
    visible.value = false
    await load(1)
    emit('detail', data.order_id)
  } catch (e) { ElMessage.error(e.message) }
  finally { saving.value = false }
}
</script>
