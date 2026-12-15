<template>
  <article class="receipt">
    <header>
      <div>
        <div class="order-no">{{ order.order_no }}</div>
        <h3>{{ order.terms.product_name }} × {{ order.quantity }}</h3>
      </div>
      <el-tag :type="tone(order.status)">{{ states[order.status] }}</el-tag>
    </header>
    <p>{{ termsLabel(order.terms) }}</p>
    <div class="amount"><span>订单金额</span><b>{{ price(order.amount) }}</b></div>
    <div v-if="order.status === 'pending'" class="notice">
      请在 {{ formatDateTime(order.reserved_until) }} 前联系商家确认收款。本站不会自动扣款。
      若已在外部付款，请勿重复支付或取消订单。
    </div>
    <p v-else-if="order.status === 'refunded'">退款已登记，原卡及相关授权已收回。如有疑问请联系商家。</p>
    <p v-else-if="['expired','cancelled'].includes(order.status)">本单已停止交付。已在外部支付的订单，请联系商家核实。</p>
    <section v-if="order.cards.length">
      <h4>交付卡密</h4>
      <p>卡密请勿转发。首次激活开始计时，补发会保留原授权期限及绑定设备。</p>
      <div class="credential" v-for="card in order.cards" :key="card.id">
        <div><code>{{ card.card }}</code><div>卡号 ID {{ card.id }} · {{ card.status !== 'enabled' ? '已停用' : card.expires_at ? formatDateTime(card.expires_at) + ' 到期' : '待激活' }}</div></div>
        <el-button text type="primary" @click="copy(card.card)">复制</el-button>
      </div>
    </section>
    <p>服务联系　{{ order.terms.contact }}</p>
    <p>售后条款　{{ order.terms.refund_policy }}</p>
    <div class="actions">
      <el-button type="primary" plain @click="refresh" :loading="busy">刷新进度</el-button>
      <el-button v-if="!hasOpen" @click="showForm = !showForm" :disabled="busy">{{ showForm ? '收起申请' : '申请售后' }}</el-button>
      <el-button v-if="order.status === 'pending'" text type="danger" @click="cancel" :disabled="busy">取消订单</el-button>
    </div>
    <form v-if="showForm && !hasOpen" @submit.prevent="submit">
      <el-select v-model="kind" aria-label="售后类型">
        <el-option v-for="entry in options" :key="entry[0]" :label="entry[1]" :value="entry[0]" />
      </el-select>
      <el-input v-model.trim="message" type="textarea" maxlength="500" :rows="3" show-word-limit
        placeholder="请描述问题，可填写卡号 ID。请勿填写完整卡密、查询密钥或支付账户信息。" />
      <ChallengeInput ref="challenge" />
      <el-button type="primary" native-type="submit" :loading="busy">提交申请</el-button>
    </form>
    <section v-if="order.cases.length">
      <h4>售后进度</h4>
      <div class="case" v-for="(item, i) in order.cases" :key="i">
        <b>{{ caseTypes[item.kind] }} · {{ states[item.status] }}</b>
        <p>{{ item.message }}</p>
        <p v-if="item.response">商家回复　{{ item.response }}</p>
        <small>{{ formatDateTime(item.updated_at) }}</small>
      </div>
    </section>
  </article>
</template>

<script setup>
import { ref, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { formatDateTime } from '@/utils/datetime'
import { caseTypes, price, termsLabel, tone, states, copy } from '@/utils/commerce'
import { requestId } from '@/utils/requestId'
import request from '@/utils/request'
import ChallengeInput from './ChallengeInput.vue'

const props = defineProps({ order: { type: Object, required: true }, credentials: { type: Object, required: true } })
const emit = defineEmits(['update'])
const busy = ref(false)
const challenge = ref(null)
const showForm = ref(false)
const message = ref('')
const kind = ref('delivery')
let ticketId = requestId()
const options = computed(() => Object.entries(caseTypes).filter(([key]) =>
  !['refund','replacement'].includes(key) || props.order.status === 'fulfilled'))
const hasOpen = computed(() => props.order.cases.some(c => ['open','processing'].includes(c.status)))
async function reload() {
  const { data } = await request.post('/public/store/lookup', props.credentials)
  emit('update', data)
}
async function act(action) {
  if (busy.value) return
  busy.value = true
  try {
    await action()
    await reload()
  } catch (e) {
    ElMessage.error(e.message)
    challenge.value?.refresh()
  } finally { busy.value = false }
}
const refresh = () => act(async () => {})
async function cancel() {
  try {
    await ElMessageBox.confirm('将释放预留库存。如已在外部付款，请先联系商家核实。', '确定取消订单？',
      { confirmButtonText: '确认取消订单', cancelButtonText: '保留订单', type: 'warning' })
  } catch { return }
  await act(() => request.post('/public/store/cancel', props.credentials))
}
async function submit() {
  if (!message.value) return ElMessage.warning('请填写问题说明')
  await act(async () => {
    await request.post('/public/store/support', { ...props.credentials, ...challenge.value.payload(),
      kind: kind.value, message: message.value, request_id: ticketId })
    showForm.value = false
    message.value = ''
    ticketId = requestId()
    ElMessage.success('售后申请已提交')
  })
}
</script>

<style scoped>
.receipt { padding: 22px; color: #13233b; border-radius: 12px; background: #fff; border: 1px solid #dee6ef; overflow-wrap: anywhere; font-size: 14px; }
header,.amount,.credential { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.order-no,small { font-size: 12px; color: #64748b; }
h3 { font-size: 19px; margin: 6px 0 0; }
h4 { margin: 18px 0 6px; font-size: 15px; }
p { color: #526279; font-size: 14px; line-height: 1.65; white-space: pre-wrap; margin: 9px 0; }
.amount { padding: 12px 0; border-top: 1px solid #edf1f5; }
.amount b { font-size: 20px; }
.notice,.case { margin: 8px 0; padding: 12px; background: #f1f6ff; color: #25466f; border-radius: 8px; line-height: 1.7; }
.credential { padding: 12px; background: #f4f7fa; margin: 6px 0; border-radius: 8px; color: #64748b; font-size: 12px; }
code { font: 600 16px/1.7 monospace; color: #152e50; user-select: all; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
.actions .el-button { margin: 0; }
form { display: grid; gap: 12px; margin-top: 16px; }
@media(max-width: 520px) { .receipt { padding: 14px; } }
</style>
