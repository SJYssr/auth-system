<template>
  <section id="store-offers" class="offers" v-loading="loading">
    <div class="heading">
      <h2>选择授权方案</h2>
      <router-link to="/orders">查询已有订单</router-link>
    </div>
    <div class="listing" v-if="products.length">
      <article v-for="item in products" :key="item.id">
        <h3>{{ item.terms.product_name }}</h3>
        <p v-if="item.terms.description">{{ item.terms.description }}</p>
        <p>{{ termsLabel(item.terms) }}</p>
        <div class="heading">
          <strong>{{ price(item.terms.unit_price) }}<small> / 张</small></strong>
          <el-button type="primary" :disabled="!item.available" @click="choose(item)">{{ item.available ? '提交订单' : '暂时售罄' }}</el-button>
        </div>
      </article>
    </div>
    <el-empty v-else-if="!loading" description="商品暂不可用"><el-button @click="load">重新加载</el-button></el-empty>

    <el-dialog v-model="visible" :title="order ? '订单已创建' : '确认购买信息'" width="min(520px, 94vw)"
      :close-on-click-modal="false" :close-on-press-escape="!busy" :show-close="!busy" destroy-on-close append-to-body @closed="reset">
      <div v-if="selection" class="checkout">
        <template v-if="!order">
          <h3>{{ selection.terms.product_name }}</h3>
          <p>{{ termsLabel(selection.terms) }}，首次激活开始计时。</p>
          <div class="heading">
            <el-input-number v-model="count" :min="1" :max="selection.available" :precision="0" aria-label="购买数量" :disabled="busy" />
            <strong>{{ cost(selection.terms.unit_price, count) }}</strong>
          </div>
          <p>下单后保留库存 30 分钟。请联系商家确认外部付款，网站不会自动收款。</p>
          <p>服务联系　{{ selection.terms.contact }}</p>
          <p>售后条款　{{ selection.terms.refund_policy }}</p>
        </template>
        <div class="keys">
          <b>{{ order ? '订单号' : '预存编号' }}</b>
          <code class="locator">{{ order?.order_no || checkoutId }}</code>
          <b>查询密钥</b>
          <code class="buyer-key">{{ buyerKey }}</code>
          <el-button size="small" @click="saveKey">保存查询凭据</el-button>
          <el-button size="small" @click="copy(buyerKey)">复制密钥</el-button>
        </div>
        <OrderReceipt v-if="order" :order="order" :credentials="credentials" @update="order = $event" />
        <template v-else>
          <p class="privacy">持有凭据的人可以查询订单、取卡和申请售后。请勿转发。查询密钥不在浏览器中长期保存，站点只保存摘要。订单和售后信息用于交付和核账。</p>
          <el-checkbox v-model="ack">已保存凭据并同意售后条款</el-checkbox>
          <ChallengeInput ref="challenge" />
          <el-button class="send" type="primary" size="large" :loading="busy" :disabled="!ack || !count" @click="submit">确认下单</el-button>
        </template>
      </div>
    </el-dialog>
  </section>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import { copy, download, price, cost, termsLabel } from '@/utils/commerce'
import { requestId } from '@/utils/requestId'
import request from '@/utils/request'
import ChallengeInput from './ChallengeInput.vue'
import OrderReceipt from './OrderReceipt.vue'

const props = defineProps({ appId: { type: Number, required: true } })
const loading = ref(false)
const products = ref([])
const busy = ref(false)
const selection = ref(null)
const visible = ref(false)
const order = ref(null)
const ack = ref(false)
const count = ref(1)
const challenge = ref(null)
const checkoutId = ref('')
const buyerKey = ref('')
const credentials = computed(() => ({ buyer_key: buyerKey.value, checkout_id: checkoutId.value }))

async function load() {
  loading.value = true
  try {
    const { data } = await request.get('/public/store/apps/' + props.appId + '/products')
    products.value = data
  } catch (e) { ElMessage.error(e.message) }
  finally { loading.value = false }
}
function choose(product) {
  selection.value = product
  count.value = 1
  ack.value = false
  checkoutId.value = requestId()
  buyerKey.value = requestId() + requestId()
  visible.value = true
}
function reset() {
  order.value = selection.value = null
  checkoutId.value = buyerKey.value = ''
  load()
}
function saveKey() {
  const locator = order.value?.order_no || checkoutId.value
  download('订单凭据-' + locator + '.txt',
    [location.origin + location.pathname + '#/orders', order.value ? '订单号 ' + locator : '预存编号 ' + locator,
      '查询密钥 ' + buyerKey.value, '请离线妥善保存，不要转发此文件。'].join('\n'))
}
async function submit() {
  if (busy.value || !ack.value) return
  busy.value = true
  try {
    const { data } = await request.post('/public/store/orders', {
      ...challenge.value.payload(), product_id: selection.value.id, quantity: count.value,
      request_id: checkoutId.value, buyer_key: buyerKey.value, quote: selection.value.quote
    })
    order.value = { ...data, terms: selection.value.terms, quantity: count.value, cards: [], cases: [] }
    try {
      order.value = (await request.post('/public/store/lookup', credentials.value)).data
    } catch { ElMessage.warning('订单已创建，请刷新订单进度') }
  } catch (e) {
    ElMessage.error(e.message)
    challenge.value?.refresh()
  } finally { busy.value = false }
}
onMounted(load)
</script>

<style scoped>
.offers { padding: 26px; margin-bottom: 32px; border: 4px solid #111; background: #fff; color: #111; }
.offers a { color: #111; text-decoration: underline; text-underline-offset: 4px; }
.offers article { background: #fff; border: 2px solid #111; border-radius: 0; }
.offers strong, .offers p { color: #111; }
.offers .el-button { height: auto; padding: 12px 18px; font-weight: 600; border-radius: 0; background: #111; color: #fff; border: 2px solid #111; }
.offers .el-button:hover:not(:disabled) { color: #111; background: white; }
.offers .el-button:disabled { color: #787878; border-color: #ccc; background: #efefef; }
.heading { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
h2 { font-size: 20px; margin: 0; }
a { font-size: 14px; }
.listing { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,275px),1fr)); gap: 14px; margin-top: 18px; }
article { padding: 18px; display: flex; flex-direction: column; overflow-wrap: anywhere; }
article .heading { margin-top: auto; padding-top: 12px; }
h3 { margin: 0 0 6px; font-size: 17px; }
p { margin: 5px 0; font-size: 14px; color: #526279; line-height: 1.65; white-space: pre-wrap; }
strong { font-weight: 650; font-size: 22px; color: #173f78; }
small { font-size: 13px; font-weight: 400; }
.checkout { color: #1c314e; overflow-wrap: anywhere; }
.checkout .heading { margin-bottom: 14px; }
.keys { padding: 14px; background: #f0f6ff; border-radius: 8px; margin: 14px 0; }
.keys code { display: block; font-size: 13px; line-height: 1.5; user-select: all; margin: 5px 0 10px; }
.privacy { font-size: 13px; }
.send { width: 100%; margin-top: 14px; }
.checkout .el-checkbox { margin: 0 0 10px; }
@media(max-width: 600px) { .offers { padding: 15px; } }
</style>
