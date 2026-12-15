import { ElMessage } from 'element-plus'

export const states = {
  pending: '待确认', fulfilled: '已交付', paid: '待交付', expired: '已过期',
  cancelled: '已取消', refunded: '已退款', open: '待受理', processing: '处理中',
  resolved: '已解决', declined: '未通过'
}
export const caseTypes = { delivery: '交付问题', replacement: '申请补发', refund: '申请退款', other: '其他问题' }
export const units = { hours: '小时', days: '天', weeks: '周', months: '个月', years: '年' }
export const price = amount => '¥' + Number(amount ?? 0).toFixed(2)
export const cost = (amount, n) => price(Math.round(Number(amount) * 100) * n / 100)
export const duration = plan => {
  if (!plan) return '未记录期限'
  const size = plan.duration_value
  if (plan.duration_type === 'months') return size * 30 + ' 天'
  if (plan.duration_type === 'years') return size * 365 + ' 天'
  return size + ' ' + (units[plan.duration_type] || plan.duration_type)
}
export const termsLabel = t => t ?
  [duration(t), '单设备在线', t.renewable ? '可续费' : '不可续费',
    t.transfer_limit ? '每 30 天可换绑 ' + t.transfer_limit + ' 次' : '不可换绑'].join(' · ') : '历史订单，无方案快照'
export const tone = status => {
  if (['fulfilled', 'resolved'].includes(status)) return 'success'
  if (['pending', 'open', 'processing'].includes(status)) return 'warning'
  return 'info'
}
export async function copy(value) {
  try {
    await navigator.clipboard.writeText(value)
    ElMessage.success('已复制，请妥善保管')
  } catch {
    ElMessage.warning('浏览器不支持自动复制，请选中文字手动复制')
  }
}
export function download(name, content, mime = 'text/plain;charset=utf-8') {
  const link = document.createElement('a')
  link.download = name
  link.href = URL.createObjectURL(new Blob([content], { type: mime }))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
export function csvCell(value) {
  const raw = String(value ?? '')
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(raw) ? "'" + raw : raw
  return '"' + safe.replace(/"/g, '""') + '"'
}
