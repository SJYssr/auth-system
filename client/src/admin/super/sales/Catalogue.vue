<template>
  <el-empty v-if="!appId" description="请先在右上方选择应用，再配置授权方案和商品" />
  <section v-else v-loading="loading">
    <div class="toolbar">
      <h3>授权方案</h3>
      <el-button v-if="store.can('license:manage')" type="primary" plain @click="editPlan()">新建方案</el-button>
    </div>
    <el-table :data="plans" empty-text="暂无方案，请先创建一个单设备在线授权方案">
      <el-table-column prop="name" label="方案名称" min-width="160" />
      <el-table-column label="授权规则" min-width="320"><template #default="{ row }">{{ termsLabel(row) }}</template></el-table-column>
      <el-table-column label="状态" width="105"><template #default="{ row }">
        <el-tag :type="row.status === 'enabled' ? 'success' : 'info'">{{ row.status === 'enabled' ? '启用' : '停用' }}</el-tag>
      </template></el-table-column>
      <el-table-column label="操作" width="94" v-if="store.can('license:manage')" fixed="right">
        <template #default="{ row }"><el-button link type="primary" @click="editPlan(row)">编辑方案</el-button></template>
      </el-table-column>
    </el-table>
    <p class="note">授权从首次激活开始计时。每月按 30 天，每年按 365 天。方案调整不影响已下单的权益。</p>
    <div class="toolbar products">
      <h3>授权商品</h3>
      <div class="filters">
        <router-link :to="'/app/' + appId" target="_blank"><el-button>查看前台</el-button></router-link>
        <el-button type="primary" v-if="store.can('product:manage')" :disabled="!enabled.length" @click="editItem()">新建商品</el-button>
      </div>
    </div>
    <el-table :data="items" empty-text="暂无商品">
      <el-table-column label="商品 / 方案" min-width="175">
        <template #default="{ row }">{{ row.name }}<div class="secondary">{{ row.plan_name || '未关联' }}</div></template>
      </el-table-column>
      <el-table-column label="单价" min-width="120"><template #default="{ row }"><b class="money">{{ price(row.price) }}</b></template></el-table-column>
      <el-table-column label="可售数量" min-width="160"><template #default="{ row }">
        {{ row.stock === -1 ? '不限' : Math.max(0,row.stock - row.sold_count - row.reserved_count) }}
        <div class="secondary">已售 {{ row.sold_count }} · 预留 {{ row.reserved_count }}</div>
      </template></el-table-column>
      <el-table-column label="展示范围" min-width="110"><template #default="{ row }">
        <el-tag :type="row.status !== 'active' || !row.quote ? 'info' : row.published ? 'success' : 'primary'">
          {{ row.status !== 'active' ? '已下架' : !row.quote ? '方案不可用' : row.published ? '公开销售' : '仅后台' }}
        </el-tag>
      </template></el-table-column>
      <el-table-column v-if="store.can('product:manage')" label="操作" width="94" fixed="right">
        <template #default="{ row }"><el-button type="primary" link @click="editItem(row)">编辑商品</el-button></template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="visible" :title="title" width="min(530px, 94vw)" :close-on-click-modal="false" destroy-on-close append-to-body>
      <el-form label-position="top" @submit.prevent class="catalog-form">
        <el-form-item :label="isPlan ? '方案名称' : '商品名称'" required>
          <el-input v-model.trim="form.name" :placeholder="isPlan ? '例如个人月度授权' : '展示给买家的商品名称'" maxlength="100" />
        </el-form-item>
        <template v-if="isPlan">
          <el-form-item label="授权时长" required>
            <div class="split">
              <el-input-number v-model="form.duration_value" :min="1" :precision="0" aria-label="时长" />
              <el-select v-model="form.duration_type" aria-label="期限单位">
                <el-option v-for="(label, key) in units" :key="key" :value="key" :label="label" />
              </el-select>
            </div>
          </el-form-item>
          <el-form-item label="每 30 天换绑次数（0 为不可换绑）">
            <el-input-number v-model="form.transfer_limit" :min="0" :max="10000" :precision="0" aria-label="换绑次数" />
          </el-form-item>
          <el-form-item><el-switch v-model="form.renewable" active-text="允许续费" :active-value="1" :inactive-value="0" /></el-form-item>
          <el-form-item><el-switch v-model="form.status" active-value="enabled" inactive-value="disabled" active-text="启用方案" /></el-form-item>
          <el-alert type="info" :title="termsLabel(form)" :closable="false" />
        </template>
        <template v-else>
          <el-form-item label="关联方案" required>
            <el-select v-model="form.plan_id" placeholder="选择方案">
              <el-option v-for="p in plans" :key="p.id" :value="p.id" :label="p.name + ' · ' + duration(p)" :disabled="p.status !== 'enabled'" />
            </el-select>
          </el-form-item>
          <div class="split">
            <el-form-item label="单价（元）" required>
              <el-input v-model.trim="form.price" placeholder="0.00" inputmode="decimal" />
            </el-form-item>
            <el-form-item label="总库存（-1 不限）">
              <el-input-number v-model="form.stock" :min="-1" :max="2147483647" :precision="0" aria-label="总库存" />
            </el-form-item>
          </div>
          <el-form-item label="商品说明"><el-input v-model="form.description" type="textarea" :rows="2" maxlength="1000" /></el-form-item>
          <div class="split">
            <el-form-item><el-switch v-model="form.status" active-text="上架" active-value="active" inactive-value="inactive" /></el-form-item>
            <el-form-item><el-switch v-model="form.published" active-text="前台公开销售" :active-value="1" :inactive-value="0" /></el-form-item>
          </div>
          <el-form-item label="服务联系方式" :required="!!form.published">
            <el-input v-model.trim="form.contact" maxlength="160" placeholder="公开给买家的邮箱或电话" />
          </el-form-item>
          <el-form-item label="售后与退款条款" :required="!!form.published">
            <el-input v-model.trim="form.refund_policy" type="textarea" :rows="3" maxlength="1000" placeholder="说明退款条件、处理时间及联系方法" />
          </el-form-item>
          <el-alert :closable="false" type="info" title="上架后可人工建单。开启公开销售后，买家也能通过应用详情页下单。" />
        </template>
      </el-form>
      <template #footer>
        <el-button @click="visible=false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">{{ isPlan ? '保存方案' : '保存商品' }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>
<script setup>
import { ref, computed, onMounted } from 'vue'
import { useAppStore } from '@/stores/modules/app'
import request from '@/utils/request'
import { units, price, duration, termsLabel } from '@/utils/commerce'
import { allRows } from './useSalesPage'

const props = defineProps({ appId: Number })
const store = useAppStore()
const loading = ref(false)
const saving = ref(false)
const visible = ref(false)
const plans = ref([])
const items = ref([])
const enabled = computed(() => plans.value.filter(p => p.status === 'enabled'))
const isPlan = ref(true)
const form = ref({})
const title = computed(() => (form.value.id ? '编辑' : '新建') + (isPlan.value ? '方案' : '商品'))

async function load() {
  if (!props.appId) return
  loading.value = true
  try {
    const params = { app_id: props.appId }
    const result = await Promise.all([allRows('license-plans', params), allRows('products', { ...params, include_inactive: 1 })])
    plans.value = result[0]
    items.value = result[1]
  } catch (e) { ElMessage.error(e.message) }
  finally { loading.value = false }
}
function editPlan(row = {}) {
  isPlan.value = true
  form.value = { id: row.id, name: row.name || '', duration_type: row.duration_type || 'days',
    duration_value: row.duration_value || 30, renewable: row.renewable ?? 1, transfer_limit: row.transfer_limit ?? 0,
    status: row.status || 'enabled' }
  visible.value = true
}
function editItem(row = {}) {
  isPlan.value = false
  form.value = { id: row.id, name: row.name || '', plan_id: row.plan_id || enabled.value[0]?.id,
    description: row.description || '', price: row.price || '', stock: row.stock ?? -1, status: row.status || 'active',
    published: row.published ?? 0, contact: row.contact || '', refund_policy: row.refund_policy || '' }
  visible.value = true
}
async function save() {
  if (saving.value) return
  if (!form.value.name) return ElMessage.warning('请填写名称')
  if (!isPlan.value && (form.value.stock == null || !form.value.price)) return ElMessage.warning('请填写单价和库存')
  if (isPlan.value && (!form.value.duration_value || form.value.transfer_limit == null)) return ElMessage.warning('请填写期限和换绑次数')
  saving.value = true
  const { id, ...data } = form.value
  const path = isPlan.value ? '/admin/license-plans' : '/admin/products'
  try {
    const payload = { ...data, app_id: props.appId }
    if (id) await request.put(path + '/' + id, payload)
    else await request.post(path, payload)
    visible.value = false
    ElMessage.success('已保存')
    await load()
  } catch (e) { ElMessage.error(e.message) }
  finally { saving.value = false }
}
onMounted(load)
</script>
<style scoped>
.products { margin-top: 32px; }
.split { display: grid; width: 100%; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.catalog-form :deep(.el-input-number) { width: 100%; }
.catalog-form :deep(.el-form-item) { margin-bottom: 14px; }
</style>
