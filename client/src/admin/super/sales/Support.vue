<template>
  <div>
    <div class="toolbar">
      <div class="filters">
        <el-input v-model.trim="filters.order_no" style="width: 235px" placeholder="输入完整订单号" clearable @clear="load(1)" @keyup.enter="load(1)" />
        <el-select v-model="filters.status" clearable placeholder="全部状态" style="width: 150px" @change="load(1)">
          <el-option v-for="s in ['open','processing','resolved','declined']" :key="s" :value="s" :label="states[s]" />
        </el-select>
        <el-button @click="load(1)" :loading="busy">查询</el-button>
      </div>
    </div>
    <el-table v-loading="busy" :data="rows" empty-text="暂无售后申请">
      <el-table-column label="订单号 / 应用" min-width="260">
        <template #default="{ row }"><el-button link type="primary" @click="emit('detail', row.order_id)">{{ row.order_no }}</el-button>
          <div class="secondary">{{ row.app_name }} · {{ row.created_by ? '人工登记' : '买家申请' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="问题" min-width="220">
        <template #default="{ row }"><b>{{ caseTypes[row.kind] }}</b><div class="secondary">{{ row.message }}</div></template>
      </el-table-column>
      <el-table-column label="处理情况" min-width="165">
        <template #default="{ row }"><el-tag :type="tone(row.status)">{{ states[row.status] }}</el-tag><div v-if="row.response" class="secondary">{{ row.response }}</div></template>
      </el-table-column>
      <el-table-column label="最近更新" min-width="200">
        <template #default="{ row }">{{ formatDateTime(row.updated_at) }}<div class="secondary" v-if="row.handled_by">操作员 {{ row.handled_by }}</div></template>
      </el-table-column>
      <el-table-column label="操作" fixed="right" width="115">
        <template #default="{ row }">
          <el-button link type="primary" v-if="['open','processing'].includes(row.status)" @click="start(row)">回复</el-button>
          <el-button link @click="emit('detail', row.order_id)">订单</el-button>
        </template>
      </el-table-column>
    </el-table>
    <el-pagination :current-page="page" :page-size="pageSize" :total="total" layout="total, prev, pager, next" @current-change="load" />

    <el-dialog v-model="visible" title="处理售后" width="min(470px, 94vw)" :close-on-click-modal="false" append-to-body>
      <template v-if="selected">
        <b>{{ selected.order_no }} · {{ caseTypes[selected.kind] }}</b>
        <p>{{ selected.message }}</p>
        <el-form label-position="top">
          <el-form-item label="处理结果">
            <el-radio-group v-model="form.status">
              <el-radio-button value="processing">处理中</el-radio-button>
              <el-radio-button value="resolved">已解决</el-radio-button>
              <el-radio-button value="declined">未通过</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <el-form-item :label="selected.created_by ? '处理说明' : '回复内容（买家可见）'" required>
            <el-input v-model.trim="form.response" type="textarea" :rows="4" maxlength="500" placeholder="说明处理情况及后续安排，请勿填写卡密" />
          </el-form-item>
          <el-alert v-if="['refund','replacement'].includes(selected.kind)" type="info" :closable="false" title="请先通过订单详情处理退款或补发，再将申请标为已解决。" />
        </el-form>
      </template>
      <template #footer>
        <el-button @click="visible=false">返回</el-button>
        <el-button type="primary" @click="save" :loading="saving" :disabled="!form.response">保存回复</el-button>
      </template>
    </el-dialog>
  </div>
</template>
<script setup>
import { ref } from 'vue'
import request from '@/utils/request'
import { formatDateTime } from '@/utils/datetime'
import { states, caseTypes, tone } from '@/utils/commerce'
import { useSalesPage } from './useSalesPage'
const props = defineProps({ appId: Number, revision: Number })
const emit = defineEmits(['detail'])
const { rows, filters, busy, page, pageSize, total, load } = useSalesPage('support', props)
const visible = ref(false)
const saving = ref(false)
const selected = ref(null)
const form = ref({})
function start(row) {
  selected.value = row
  form.value = { status: 'processing', response: row.response || '' }
  visible.value = true
}
async function save() {
  if (saving.value) return
  saving.value = true
  try {
    await request.put('/admin/support/' + selected.value.id, form.value)
    visible.value = false
    ElMessage.success('已保存处理结果')
    await load()
  } catch (e) { ElMessage.error(e.message) }
  finally { saving.value = false }
}
</script>
<style scoped>
p { line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
