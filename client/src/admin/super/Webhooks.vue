<template>
  <el-main>
    <!-- 操作栏 -->
    <div class="search-section">
      <el-button v-if="appStore.can('webhook:manage')" type="primary" @click="openCreate">
        <el-icon><Plus /></el-icon>
        新建 Webhook
      </el-button>
      <span class="hint">卡密激活/禁用/启用/删除事件将 POST 推送到订阅的 URL（HMAC-SHA256 签名）</span>
    </div>

    <!-- 列表 -->
    <div class="table-section">
      <el-table :data="rows" v-loading="tableLoading" style="width: 100%"
        :cell-style="{ borderColor: '#e8e8e8' }" :header-cell-style="{ borderColor: '#e8e8e8' }">
        <el-table-column prop="app_name" label="应用" min-width="120" show-overflow-tooltip />
        <el-table-column prop="url" label="推送地址" min-width="220" show-overflow-tooltip />
        <el-table-column prop="events" label="订阅事件" min-width="200">
          <template #default="{ row }">
            <el-tag v-for="e in parseEvents(row.events)" :key="e" size="small" style="margin-right:4px">{{ e }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="status" label="状态" width="90">
          <template #default="{ row }">
            <el-tag :type="row.status === 'enabled' ? 'success' : 'info'" size="small">
              {{ row.status === 'enabled' ? '启用' : '停用' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="created_at" label="创建时间" width="210">
          <template #default="{ row }">{{ formatTime(row.created_at) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="290" fixed="right">
          <template #default="{ row }">
            <el-button v-if="appStore.can('webhook:manage')" size="small" @click="handleTest(row)">测试</el-button>
            <el-button size="small" @click="openDeliveries(row)">投递记录</el-button>
            <el-button v-if="appStore.can('webhook:manage')" size="small" @click="openEdit(row)">编辑</el-button>
            <el-button v-if="appStore.can('webhook:manage')" type="danger" size="small" @click="handleDelete(row)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <el-empty description="暂无 webhook，点击「新建 Webhook」订阅卡密事件" />
        </template>
      </el-table>
    </div>

    <!-- 分页 -->
    <div class="pagination-section" v-if="pagination.total_records > 0">
      <el-pagination v-model:current-page="pagination.page" v-model:page-size="pagination.per_page"
        :total="pagination.total_records" layout="total, prev, pager, next" @current-change="fetchList" />
    </div>

    <!-- 新建/编辑弹窗 -->
    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑 Webhook' : '新建 Webhook'" width="560px">
      <el-form :model="form" label-width="90px">
        <el-form-item label="应用" required>
          <el-select v-model="form.app_id" placeholder="选择应用" filterable style="width: 100%" :disabled="!!form.id">
            <el-option v-for="app in appOptions" :key="app.id" :label="app.app_name" :value="app.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="推送地址" required>
          <el-input v-model="form.url" placeholder="https://your-server.com/webhook" />
        </el-form-item>
        <el-form-item label="订阅事件" required>
          <el-select v-model="form.events" multiple style="width: 100%" placeholder="选择要订阅的事件">
            <el-option v-for="e in allEvents" :key="e" :label="e" :value="e" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="!form.id" label="签名密钥">
          <el-input v-model="form.secret" placeholder="留空自动生成（创建后可在编辑时更换）" />
        </el-form-item>
        <el-form-item label="状态">
          <el-switch v-model="form.status" active-value="enabled" inactive-value="disabled"
            active-text="启用" inactive-text="停用" />
        </el-form-item>
        <el-alert v-if="createdSecret" type="success" :closable="false"
          :title="`签名密钥（仅此一次完整展示，请立即保存）：${createdSecret}`"
          description="每次推送都会携带 X-Webhook-Signature: sha256=HMAC_SHA256(secret, body)，用于接收端验签。" />
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="handleSave">保存</el-button>
      </template>
    </el-dialog>

    <!-- 投递记录弹窗：每次推送的投递结果与自动重试状态 -->
    <el-dialog v-model="deliveriesVisible" :title="`投递记录 — ${deliveriesHookName}`" width="860px">
      <el-alert type="info" :closable="false" style="margin-bottom:12px"
        title="投递失败会按 30s/1m/5m/30m/1h 自动重试，重试耗尽后标记为失败，可手动重试。" />
      <el-table :data="deliveries" v-loading="deliveriesLoading" size="small" style="width: 100%"
        :cell-style="{ borderColor: '#e8e8e8' }" :header-cell-style="{ borderColor: '#e8e8e8' }">
        <el-table-column prop="event" label="事件" width="140" />
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag :type="deliveryStatusType(row.status)" size="small">{{ deliveryStatusText(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="attempts" label="尝试次数" width="90" />
        <el-table-column prop="last_status_code" label="响应码" width="80">
          <template #default="{ row }">{{ row.last_status_code ?? '-' }}</template>
        </el-table-column>
        <el-table-column prop="last_error" label="最后错误" min-width="160" show-overflow-tooltip>
          <template #default="{ row }">{{ row.last_error || '-' }}</template>
        </el-table-column>
        <el-table-column label="创建时间" width="210">
          <template #default="{ row }">{{ formatTime(row.created_at) }}</template>
        </el-table-column>
        <el-table-column label="成功时间" width="210">
          <template #default="{ row }">{{ row.delivered_at ? formatTime(row.delivered_at) : '-' }}</template>
        </el-table-column>
        <el-table-column label="操作" width="90" fixed="right">
          <template #default="{ row }">
            <el-button v-if="appStore.can('webhook:manage') && ['pending', 'failed'].includes(row.status)" size="small" type="primary" link @click="handleRetryDelivery(row)">重试</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <el-empty description="暂无投递记录（触发一次卡密事件或点击「测试」后出现）" />
        </template>
      </el-table>
      <div style="display:flex;justify-content:flex-end;margin-top:12px" v-if="deliveryPagination.total_records > 0">
        <el-pagination v-model:current-page="deliveryPagination.page" v-model:page-size="deliveryPagination.per_page"
          :total="deliveryPagination.total_records" layout="total, prev, pager, next" @current-change="fetchDeliveries" />
      </div>
    </el-dialog>
  </el-main>
</template>

<script setup>
import { useAppStore } from '@/stores/modules/app'
import { formatDateTime } from '@/utils/datetime'

import { ref, reactive, onMounted } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus } from '@element-plus/icons-vue'
import { superWebhookService, superAppService } from '@/utils/service'

// 统一时间格式：2026年11月08日 19:20:04（见 utils/datetime.js）
const appStore = useAppStore()

const formatTime = formatDateTime

const allEvents = ['card.activated', 'card.disabled', 'card.enabled', 'card.deleted']

const rows = ref([])
const tableLoading = ref(true)
const appOptions = ref([])
const dialogVisible = ref(false)
const saving = ref(false)
const createdSecret = ref('')
const pagination = ref({ page: 1, per_page: 20, total_records: 0 })
const form = reactive({ id: null, app_id: null, url: '', events: [], secret: '', status: 'enabled' })

const parseEvents = (json) => {
  try { return JSON.parse(json || '[]') } catch { return [] }
}

const fetchList = async () => {
  try {
    tableLoading.value = true
    const response = await superWebhookService.getAll({ page: pagination.value.page, per_page: pagination.value.per_page })
    rows.value = response.data || []
    pagination.value.total_records = Number(response.pagination?.total_records) || 0
  } catch (error) {
    ElMessage.error(error.message || '获取webhook列表失败')
  } finally {
    tableLoading.value = false
  }
}

const fetchAppOptions = async () => {
  try {
    const response = await superAppService.getAll({ page: 1, per_page: 200 })
    appOptions.value = response.data || []
  } catch { /* 下拉加载失败不阻塞 */ }
}

const openCreate = () => {
  Object.assign(form, { id: null, app_id: null, url: '', events: ['card.activated'], secret: '', status: 'enabled' })
  createdSecret.value = ''
  dialogVisible.value = true
}

const openEdit = (row) => {
  Object.assign(form, { id: row.id, app_id: row.app_id, url: row.url, events: parseEvents(row.events), secret: '', status: row.status })
  createdSecret.value = ''
  dialogVisible.value = true
}

const handleSave = async () => {
  if (!form.app_id || !form.url || form.events.length === 0) {
    ElMessage.warning('应用、推送地址与订阅事件均为必填')
    return
  }
  try {
    saving.value = true
    if (form.id) {
      await superWebhookService.update(form.id, { url: form.url, events: form.events, status: form.status })
      ElMessage.success('更新成功')
    } else {
      const response = await superWebhookService.create({ app_id: form.app_id, url: form.url, events: form.events, secret: form.secret, status: form.status })
      createdSecret.value = response.data?.secret || ''
      ElMessage.success('创建成功')
    }
    if (!createdSecret.value) dialogVisible.value = false
    fetchList()
  } catch (error) {
    ElMessage.error(error.message || '保存失败')
  } finally {
    saving.value = false
  }
}

const handleDelete = async (row) => {
  try {
    await ElMessageBox.confirm('确定要删除该 webhook 吗？删除后将不再推送事件。', '删除确认', { type: 'warning' })
  } catch { return }
  try {
    await superWebhookService.delete(row.id)
    ElMessage.success('删除成功')
    fetchList()
  } catch (error) {
    ElMessage.error(error.message || '删除失败')
  }
}

const handleTest = async (row) => {
  try {
    const response = await superWebhookService.test(row.id)
    ElMessage.success(response.message || '测试事件投递成功')
  } catch (error) {
    ElMessage.error(error.message || '测试事件发送失败')
  }
}

// ===== 投递记录 =====
const deliveriesVisible = ref(false)
const deliveriesLoading = ref(false)
const deliveries = ref([])
const deliveriesHookId = ref(null)
const deliveriesHookName = ref('')
const deliveryPagination = ref({ page: 1, per_page: 10, total_records: 0 })

const deliveryStatusText = (status) => ({ pending: '重试中', success: '成功', failed: '失败', archived: '已归档' }[status] || status)
const deliveryStatusType = (status) => ({ pending: 'warning', success: 'success', failed: 'danger' }[status] || 'info')

const fetchDeliveries = async () => {
  if (!deliveriesHookId.value) return
  try {
    deliveriesLoading.value = true
    const response = await superWebhookService.getDeliveries(deliveriesHookId.value, {
      page: deliveryPagination.value.page,
      per_page: deliveryPagination.value.per_page
    })
    deliveries.value = response.data || []
    deliveryPagination.value.total_records = Number(response.pagination?.total_records) || 0
  } catch (error) {
    ElMessage.error(error.message || '获取投递记录失败')
  } finally {
    deliveriesLoading.value = false
  }
}

const openDeliveries = (row) => {
  deliveriesHookId.value = row.id
  deliveriesHookName.value = `${row.app_name || ''} #${row.id}`.trim()
  deliveries.value = []
  deliveryPagination.value.page = 1
  deliveriesVisible.value = true
  fetchDeliveries()
}

const handleRetryDelivery = async (row) => {
  try {
    await superWebhookService.retryDelivery(deliveriesHookId.value, row.id)
    ElMessage.success('已加入重试队列（约 30 秒内发出）')
    fetchDeliveries()
  } catch (error) {
    ElMessage.error(error.message || '重试失败')
  }
}

onMounted(() => {
  fetchList()
  fetchAppOptions()
})
</script>

<style scoped>
.search-section {
  display: flex;
  gap: 10px;
  align-items: center;
  margin-bottom: 16px;
}

.hint {
  color: #6b7280;
  font-size: 13px;
}
</style>
