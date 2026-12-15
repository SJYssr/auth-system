<template>
  <div>
    <div class="toolbar">
      <div class="filters">
        <el-input v-model.trim="filters.order_no" placeholder="完整订单号" style="width: 185px" clearable @keyup.enter="load(1)" @clear="load(1)" />
        <el-input v-model.trim="filters.reference" placeholder="外部凭证号" style="width: 165px" clearable @keyup.enter="load(1)" @clear="load(1)" />
        <el-select v-model="filters.kind" clearable style="width: 115px" placeholder="收支类型" @change="load(1)">
          <el-option value="receipt" label="收款" /><el-option value="refund" label="退款" />
        </el-select>
        <el-select v-model="filters.state" clearable style="width: 125px" placeholder="核对状态" @change="load(1)">
          <el-option value="pending" label="待核对" /><el-option value="difference" label="有差异" /><el-option value="matched" label="已一致" />
        </el-select>
        <el-date-picker v-model="filters.range" type="daterange" start-placeholder="开始日期" end-placeholder="结束日期"
          value-format="YYYY-MM-DD" range-separator="至" style="width: 265px; max-width: 100%" @change="load(1)" />
        <el-button @click="load(1)" :loading="busy">查询</el-button>
      </div>
      <el-button :disabled="!rows.length || busy" @click="exportPage">导出本页 CSV</el-button>
    </div>
    <div class="totals">
      <div>收款<b>{{ price(totals.receipts) }}</b></div>
      <div>退款<b>{{ price(totals.refunds) }}</b></div>
      <div>净额<b>{{ price(totals.net) }}</b></div>
      <div>待核对 / 有差异<b>{{ totals.pending || 0 }} / {{ totals.differences || 0 }}</b></div>
    </div>
    <p class="note">合计涵盖当前筛选范围内已登记的全部收支。按外部凭证逐笔核对，核对记录将保留。</p>
    <el-table v-loading="busy" :data="rows" empty-text="暂无收支记录">
      <el-table-column label="订单号 / 应用" min-width="255">
        <template #default="{ row }"><el-button link type="primary" @click="emit('detail',row.order_id)">{{ row.order_no }}</el-button><div class="secondary">{{ row.app_name }}</div></template>
      </el-table-column>
      <el-table-column label="收支金额" min-width="145"><template #default="{ row }">
        <b :class="row.kind === 'receipt' ? 'income' : 'outgoing'">{{ row.kind === 'receipt' ? '收款 +' : '退款 −' }}{{ price(row.amount) }}</b>
      </template></el-table-column>
      <el-table-column label="凭证号 / 登记人" min-width="180"><template #default="{ row }">{{ row.reference }}<div class="secondary">操作员 {{ row.operator_id }}</div></template></el-table-column>
      <el-table-column label="登记时间" min-width="194"><template #default="{ row }">{{ formatDateTime(row.created_at) }}</template></el-table-column>
      <el-table-column label="核对状态" min-width="108"><template #default="{ row }">
        <el-tag :type="row.matched == null ? 'info' : row.matched ? 'success' : 'danger'">{{ label(row) }}</el-tag>
      </template></el-table-column>
      <el-table-column label="操作" width="80" fixed="right"><template #default="{ row }">
        <el-button link type="primary" @click="start(row)">核对</el-button>
      </template></el-table-column>
    </el-table>
    <el-pagination :current-page="page" :page-size="pageSize" :total="total" layout="total, prev, pager, next" @current-change="load" />
    <el-dialog v-model="visible" title="核对外部流水" width="min(480px, 94vw)" append-to-body :close-on-click-modal="false">
      <div v-if="selected" class="check-form">
        <b>{{ selected.kind === 'receipt' ? '收款' : '退款' }} {{ price(selected.amount) }} · {{ selected.reference }}</b>
        <p>{{ selected.order_no }}　{{ selected.note }}</p>
        <el-form label-position="top">
          <el-checkbox v-model="form.missing">外部没有对应流水</el-checkbox>
          <template v-if="!form.missing">
            <el-form-item label="外部实际凭证号" required><el-input v-model.trim="form.reference" maxlength="100" placeholder="依据外部记录填写" /></el-form-item>
            <el-form-item label="外部实际金额（元）" required><el-input v-model.trim="form.amount" inputmode="decimal" placeholder="按实际金额填写" /></el-form-item>
          </template>
          <el-form-item label="核对说明"><el-input v-model.trim="form.note" placeholder="发现差异时必填" maxlength="255" /></el-form-item>
        </el-form>
        <h4 v-if="history.length">历史核对记录</h4>
        <p v-for="item in history" :key="item.id">
          {{ formatDateTime(item.created_at) }} · 操作员 {{ item.operator_id }} · {{ label(item) }}<br/>
          {{ item.observed_reference || '无对应流水' }} {{ item.observed_amount == null ? '' : price(item.observed_amount) }}　{{ item.note }}
        </p>
      </div>
      <template #footer>
        <el-button @click="visible=false">返回</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存核对结果</el-button>
      </template>
    </el-dialog>
  </div>
</template>
<script setup>
import { ref } from 'vue'
import request from '@/utils/request'
import { requestId } from '@/utils/requestId'
import { formatDateTime } from '@/utils/datetime'
import { price, csvCell, download } from '@/utils/commerce'
import { useSalesPage } from './useSalesPage'
const props = defineProps({ appId: Number, revision: Number })
const emit = defineEmits(['detail'])
const { rows, filters, busy, page, pageSize, total, totals, load } = useSalesPage('ledger', props)
const visible = ref(false)
const saving = ref(false)
const selected = ref(null)
const form = ref({})
const history = ref([])
const label = row => row.matched == null ? '待核对' : row.matched ? '已一致' : '有差异'
function exportPage() {
  const lines = [['订单号','应用','类型','金额','凭证号','操作员','登记时间','状态','外部单号','外部金额','核对说明','核对人','核对时间']]
  for (const row of rows.value) lines.push([row.order_no,row.app_name,row.kind === 'receipt' ? '收款' : '退款',
    row.amount,row.reference,row.operator_id,formatDateTime(row.created_at),label(row),row.observed_reference,row.observed_amount,
    row.check_note,row.checked_by,formatDateTime(row.checked_at, '')])
  download('收支对账-第' + page.value + '页.csv','\uFEFF' + lines.map(r => r.map(csvCell).join(',')).join('\r\n'),'text/csv;charset=utf-8')
}
async function start(row) {
  try {
    const { data } = await request.get('/admin/ledger/' + row.id + '/checks')
    selected.value = row
    history.value = data
    form.value = { request_id: requestId(), reference: '', amount: '', missing: false, note: '' }
    visible.value = true
  } catch (e) { ElMessage.error(e.message) }
}
async function save() {
  if (saving.value) return
  saving.value = true
  try {
    const { data } = await request.post('/admin/ledger/' + selected.value.id + '/check', form.value)
    visible.value = false
    if (data.matched) ElMessage.success('凭证号与金额一致')
    else ElMessage.warning('已登记差异，请核查原因')
    await load()
  } catch (e) { ElMessage.error(e.message) }
  finally { saving.value = false }
}
</script>
<style scoped>
.totals { display: grid; grid-template-columns: repeat(4, 1fr); background: #f6f9fd; border-radius: 10px; padding: 18px; gap: 12px; color: #637187; font-size: 13px; }
.totals b { display: block; font-size: 20px; margin-top: 6px; color: #14263e; font-variant-numeric: tabular-nums; }
.income { color: #057857; }
.outgoing { color: #b45309; }
.check-form { overflow-wrap: anywhere; }
.check-form p { line-height: 1.7; }
@media(max-width:720px) { .totals { grid-template-columns: repeat(2, minmax(0,1fr)); } .totals b { font-size: 17px; overflow-wrap: anywhere; } }
</style>
