<template>
  <el-drawer :model-value="true" title="订单详情" size="min(670px, 98vw)" append-to-body destroy-on-close :before-close="close">
    <div v-loading="loading" class="detail">
      <template v-if="order">
        <div class="row">
          <b class="number">{{ order.order_no }}</b>
          <el-tag :type="tone(order.effective_status)">{{ states[order.effective_status] }}</el-tag>
        </div>
        <div class="summary">
          <div class="row"><h3>{{ order.product_name }} × {{ order.quantity }}</h3><strong>{{ price(order.amount) }}</strong></div>
          <p>{{ order.app_name }} · {{ order.policy_snapshot?.plan_name || '历史订单' }}</p>
          <p>{{ termsLabel(order.policy_snapshot) }}</p>
          <p v-if="order.policy_snapshot?.refund_policy">售后条款　{{ order.policy_snapshot.refund_policy }}</p>
          <p>下单时间　{{ formatDateTime(order.created_at) }}</p>
          <p v-if="order.customer_email">联系邮箱　{{ order.customer_email }}</p>
          <p v-if="order.reserved_until && order.status === 'pending'">库存保留至　{{ formatDateTime(order.reserved_until) }}</p>
          <p v-if="order.paid_at">人工确认　{{ formatDateTime(order.paid_at) }}</p>
          <p v-if="order.pay_transaction_id">收款凭证　{{ order.pay_transaction_id }}</p>
          <p v-if="order.refunded_at">退款登记　{{ formatDateTime(order.refunded_at) }}</p>
          <p v-if="order.cancellation_reason">取消原因　{{ order.cancellation_reason }}</p>
        </div>
        <el-alert v-if="!order.policy_snapshot" title="旧订单缺少购买快照，请核对原始凭证后处理。待确认旧单需要取消后重新建单。" type="warning" :closable="false" />
        <div class="actions">
          <el-button v-if="pending && order.policy_snapshot && can('order:fulfill')" type="primary" @click="open('fulfill')">确认收款并发卡</el-button>
          <el-button v-if="order.status === 'pending' && can('order:create')" @click="open('cancel')">取消订单</el-button>
          <el-button v-if="fulfilled && can('card:export')" type="primary" :loading="revealing" @click="toggleCodes">{{ reveal.length ? '隐藏卡密' : '查看交付卡密' }}</el-button>
          <el-button v-if="fulfilled && can('order:refund')" type="danger" plain @click="open('refund')">登记整单退款</el-button>
          <el-button v-if="can('order:support')" @click="open('support')">登记售后</el-button>
        </div>
        <div v-if="reveal.length" class="delivery">
          <p>仅向已核实的购买人交付，3 分钟后自动隐藏。</p>
          <div v-for="item in reveal" :key="item.id" class="row">
            <code>{{ item.card }}</code>
            <el-button link type="primary" @click="copy(item.card)">复制卡密</el-button>
          </div>
        </div>
        <template v-if="order.cards.length">
          <h3>授权及交付记录</h3>
          <div v-for="card in order.cards" :key="card.id" class="record">
            <div class="row">
              <b>卡号 ID {{ card.id }} · 尾号 {{ card.card_suffix }}</b>
              <el-tag :type="card.retired_at || card.status === 'disabled' ? 'info' : 'success'" size="small">
                {{ card.retire_reason === 'refund' ? '已退款收回' : card.retired_at ? '已补发作废' : card.status === 'disabled' ? '停用' : card.is_activated ? '已激活' : '未激活' }}
              </el-tag>
            </div>
            <p v-if="card.license_id">授权 ID {{ card.license_id }} · {{ formatDateTime(card.expires_at) }} 到期</p>
            <p v-if="card.replacement_for">替换卡号 ID {{ card.replacement_for }}</p>
            <div v-if="fulfilled && !card.retired_at && card.status === 'enabled'" class="actions">
              <el-button v-if="order.policy_snapshot && can('order:replace')" link type="primary" @click="open('replace',card)">补发新卡</el-button>
              <el-button v-if="order.policy_snapshot?.renewable && card.is_activated && can('card:update')" link type="primary" @click="open('renew',card)">续费授权</el-button>
            </div>
          </div>
        </template>
        <template v-if="order.replacements.length || order.renewals.length">
          <h3>变更记录</h3>
          <p v-for="r in order.replacements" :key="r.previous_id">{{ formatDateTime(r.created_at) }} · 操作员 {{ r.operator_id }} · 补发 {{ r.previous_id }} → {{ r.replacement_id }}　{{ r.reason }}</p>
          <p v-for="(r,i) in order.renewals" :key="'renew'+i">{{ formatDateTime(r.created_at) }} · 操作员 {{ r.operator_id }} · 卡号 ID {{ r.card_id }} 续费 {{ r.duration_days }} 天，至 {{ formatDateTime(r.expires_at) }}　{{ r.remark }}</p>
        </template>
      </template>
    </div>
  </el-drawer>
  <el-dialog v-if="order" v-model="show" :title="titles[action]" width="min(490px, 94vw)" :close-on-click-modal="false" append-to-body destroy-on-close>
    <el-form label-position="top" @submit.prevent>
      <p>{{ order.order_no }} · {{ price(order.amount) }}</p>
      <template v-if="action === 'fulfill' || action === 'refund'">
        <el-alert :closable="false" :type="action === 'refund' ? 'warning' : 'info'" :title="action === 'refund' ?
          '登记后将立即撤销整单授权，包括已续费时长。此操作不会转出资金。' :
          '核对真实到账金额和唯一外部凭证。确认后立即发卡，不会向买家扣款。'" />
        <el-form-item :label="action === 'refund' ? '实际退款金额（元）' : '实际到账金额（元）'" required>
          <el-input v-model.trim="form.amount" placeholder="请根据外部记录填写金额" inputmode="decimal" />
        </el-form-item>
        <el-form-item :label="action === 'refund' ? '退款凭证号' : '收款凭证号'" required>
          <el-input v-model.trim="form.reference" placeholder="输入唯一外部凭证号" maxlength="100" />
        </el-form-item>
      </template>
      <el-alert v-if="action === 'replace'" type="warning" :closable="false" :title="'卡号 ID ' + form.card_id + ' 将永久作废。补发保留原到期日、设备绑定和换绑记录。'" />
      <template v-if="action === 'support'">
        <el-form-item label="申请类型">
          <el-select v-model="form.kind">
            <el-option v-for="(label,kind) in caseTypes" :key="kind" :label="label" :value="kind" :disabled="!fulfilled && ['replacement','refund'].includes(kind)" />
          </el-select>
        </el-form-item>
      </template>
      <el-form-item v-if="action === 'renew'" label="续费天数" required>
        <el-input-number v-model="form.duration_days" :min="1" :max="3650" :precision="0" />
      </el-form-item>
      <el-form-item v-if="action !== 'fulfill'" :label="action === 'support' ? '售后说明' : action === 'renew' ? '续费备注' : '处理原因'" required>
        <el-input v-model.trim="form.reason" type="textarea" maxlength="255" :rows="3" placeholder="填写情况说明，请勿输入完整卡密" />
      </el-form-item>
      <el-checkbox v-if="ackRequired" v-model="form.confirmed">{{ action === 'refund' ? '已在外部全额退款，并核实凭证' : '已确认外部款项全额到账' }}</el-checkbox>
    </el-form>
    <template #footer>
      <el-button @click="show=false" :disabled="saving">返回</el-button>
      <el-button :type="action === 'refund' ? 'danger' : 'primary'" :disabled="ackRequired && !form.confirmed" @click="submit" :loading="saving">{{ titles[action] }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useAppStore } from '@/stores/modules/app'
import { formatDateTime } from '@/utils/datetime'
import { caseTypes, termsLabel, price, states, tone, copy } from '@/utils/commerce'
import request from '@/utils/request'
import { requestId } from '@/utils/requestId'

const props = defineProps({ id: { type: Number, required: true } })
const emit = defineEmits(['changed','close'])
const { can } = useAppStore()
const order = ref(null)
const loading = ref(false)
const saving = ref(false)
const revealing = ref(false)
const reveal = ref([])
const show = ref(false)
const action = ref('')
const titles = { fulfill: '确认收款并发卡', refund: '登记整单退款', cancel: '确认取消订单', replace: '确认补发', renew: '确认续费', support: '提交售后' }
const form = ref({})
const pending = computed(() => order.value?.effective_status === 'pending')
const fulfilled = computed(() => order.value?.status === 'fulfilled')
const ackRequired = computed(() => ['refund','fulfill'].includes(action.value))
const path = '/admin/orders/' + props.id
let revealTimer
let generation = 0
function hide() {
  generation++
  clearTimeout(revealTimer)
  reveal.value = []
  revealing.value = false
}
function close() {
  if (!saving.value) { hide(); emit('close') }
}
async function load() {
  hide()
  loading.value = true
  try { order.value = (await request.get(path)).data }
  catch (e) { ElMessage.error(e.message); emit('close') }
  finally { loading.value = false }
}
async function toggleCodes() {
  if (reveal.value.length) return hide()
  const current = ++generation
  revealing.value = true
  try {
    const { data } = await request.get(path + '/delivery')
    if (current !== generation) return
    reveal.value = data
    revealTimer = setTimeout(hide, 180000)
  } catch (e) { ElMessage.error(e.message) }
  finally { revealing.value = false }
}
function open(name, card) {
  hide()
  action.value = name
  form.value = { card_id: card?.id, amount: '', reference: '', reason: '', duration_days: 30,
    request_id: requestId(), kind: 'delivery', confirmed: false }
  show.value = true
}
async function submit() {
  if (saving.value) return
  const { amount, reference, confirmed, reason, card_id, request_id, duration_days, kind } = form.value
  if (ackRequired.value && (!confirmed || !amount || !reference)) return ElMessage.warning('请核实金额和凭证')
  if (action.value !== 'fulfill' && !reason) return ElMessage.warning('请填写情况说明')
  const actions = {
    fulfill: { amount, transaction_id: reference, pay_method: 'manual' },
    cancel: { reason },
    refund: { amount, reference, confirmed, reason },
    replace: { card_id, request_id, reason },
    renew: { duration_days, request_id, remark: reason },
    support: { kind, request_id, message: reason }
  }
  const url = action.value === 'renew' ? '/admin/cards/' + card_id + '/renew' : path + '/' + action.value
  saving.value = true
  try {
    await request.post(url, actions[action.value])
    show.value = false
    ElMessage.success(action.value === 'fulfill' ? '已交付，可在详情中查看卡密' : '已处理')
    emit('changed')
    await load()
  } catch (e) { ElMessage.error(e.message) }
  finally { saving.value = false }
}
onMounted(load)
onUnmounted(hide)
</script>
<style scoped>
.detail { color: #1e293b; min-height: 120px; font-size: 14px; overflow-wrap: anywhere; }
.row,.actions { display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
.number { font-family: monospace; font-size: 15px; }
.actions { justify-content: flex-start; margin-top: 14px; }
.actions .el-button { margin-left: 0; }
.summary, .delivery { background: #f4f7fc; padding: 16px; border-radius: 10px; margin: 16px 0; }
.delivery code { font-size: 16px; line-height: 2; user-select: all; }
strong { font-size: 21px; }
h3 { margin: 25px 0 12px; font-size: 16px; }
.summary h3 { margin: 0; }
p { margin: 8px 0; color: #53647a; line-height: 1.6; white-space: pre-wrap; }
.record { border-bottom: 1px solid #e4eaf2; padding: 12px 0; }
.el-alert { margin-bottom: 15px; }
</style>
