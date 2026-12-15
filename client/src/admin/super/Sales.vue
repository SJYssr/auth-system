<template>
  <div class="sales">
    <div class="sales-top">
      <div>
        <h1>销售与售后</h1>
        <p>本站仅登记外部收付款。确认前请核实实际到账情况。</p>
      </div>
      <el-select v-if="store.can('app:view')" v-model="appId" filterable clearable placeholder="全部应用" aria-label="按应用筛选" style="width: 240px" @change="closeDetail">
        <el-option v-for="app in apps" :key="app.id" :value="app.id" :label="app.app_name" />
      </el-select>
    </div>
    <el-tabs v-model="tab" class="sales-tabs" @tab-change="closeDetail">
      <el-tab-pane label="订单交付" name="orders" />
      <el-tab-pane v-if="store.can('license:view')" label="方案与商品" name="catalog" />
      <el-tab-pane v-if="store.can('order:reconcile')" label="收支对账" name="ledger" />
      <el-tab-pane v-if="store.can('order:support')" label="售后申请" name="support" />
    </el-tabs>
    <div :key="appId || 'all'" class="sales-body">
      <Orders v-if="tab === 'orders'" :app-id="appId" :revision="revision" @detail="showOrder" />
      <Catalogue v-else-if="tab === 'catalog'" :app-id="appId" />
      <Ledger v-else-if="tab === 'ledger'" :app-id="appId" :revision="revision" @detail="showOrder" />
      <Support v-else-if="tab === 'support'" :app-id="appId" :revision="revision" @detail="showOrder" />
    </div>
    <OrderDetail v-if="orderId" :key="orderId" :id="orderId" @close="closeDetail" @changed="revision++" />
  </div>
</template>
<script setup>
import { ref, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import request from '@/utils/request'
import { useAppStore } from '@/stores/modules/app'
import Orders from './sales/Orders.vue'
import Catalogue from './sales/Catalogue.vue'
import OrderDetail from './sales/OrderDetail.vue'
import Ledger from './sales/Ledger.vue'
import Support from './sales/Support.vue'

const store = useAppStore()
const route = useRoute()
const apps = ref([])
const appId = ref(Number(route.query.app_id) || undefined)
const tab = ref('orders')
const orderId = ref(null)
const revision = ref(0)
watch([tab, () => apps.value.length], () => {
  if (tab.value === 'catalog' && !appId.value && apps.value.length === 1) appId.value = apps.value[0].id
})
function showOrder(id) { orderId.value = id }
function closeDetail() { orderId.value = null }
onMounted(async () => {
  if (!store.can('app:view')) return
  try {
    let page = 1
    while (true) {
      const result = await request.get('/admin/apps', { params: { page, per_page: 200 } })
      apps.value.push(...result.data)
      if (page++ >= result.pagination.total_pages || !result.data.length) break
    }
  } catch (e) { ElMessage.error(e.message) }
})
</script>
<style scoped>
.sales { margin: 20px; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 22px 24px; color: #1e293b; min-width: 0; }
.sales-top, .sales :deep(.toolbar) { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sales-top { margin-bottom: 16px; }
h1 { font-size: 22px; margin: 0 0 6px; font-weight: 650; }
p { margin: 0; font-size: 13px; color: #64748b; }
.sales-tabs :deep(.el-tabs__content) { display: none; }
.sales-body { margin-top: 4px; }
.sales :deep(.toolbar) { margin-bottom: 16px; }
.sales :deep(.filters) { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; max-width: 100%; }
.sales :deep(.filters .el-button) { margin-left: 0; }
.sales :deep(.el-table) { --el-table-header-bg-color: #f7f9fc; --el-table-header-text-color: #475569; }
.sales :deep(.el-table .cell) { padding: 4px 12px; }
.sales :deep(.secondary) { color: #64748b; font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.sales :deep(.el-pagination) { margin-top: 16px; justify-content: flex-end; overflow-x: auto; }
.sales :deep(.money) { font-variant-numeric: tabular-nums; font-weight: 600; color: #17263d; }
.sales :deep(.note) { font-size: 13px; color: #64748b; margin: 8px 0 16px; }
.sales :deep(h3) { font-size: 16px; margin: 0; font-weight: 600; }
@media(max-width: 700px) {
  .sales { margin: 8px; padding: 14px 12px; }
  .sales :deep(.el-pagination) { justify-content: flex-start; }
}
</style>
