import { ref, reactive, watch, onMounted, onUnmounted } from 'vue'
import { ElMessage } from 'element-plus'
import request from '@/utils/request'

export function useSalesPage(path, props, initial = {}) {
  const filters = reactive({ ...initial })
  const rows = ref([])
  const totals = ref({})
  const busy = ref(false)
  const total = ref(0)
  const page = ref(1)
  const pageSize = 20
  let generation = 0
  async function load(next = page.value) {
    const attempt = ++generation
    page.value = next
    busy.value = true
    const { range, ...query } = filters
    try {
      const result = await request.get('/admin/' + path, { params: { ...query, app_id: props.appId || undefined,
        page: next, per_page: pageSize, start_date: range?.[0], end_date: range?.[1] } })
      if (attempt !== generation) return
      rows.value = result.data
      totals.value = result.totals || {}
      total.value = result.pagination.total
    } catch (e) {
      if (attempt !== generation) return
      rows.value = []
      total.value = 0
      totals.value = {}
      ElMessage.error(e.message)
    } finally { if (attempt === generation) busy.value = false }
  }
  watch(() => props.revision, () => load())
  onMounted(() => load())
  onUnmounted(() => { generation++ })
  return { filters, rows, totals, total, page, pageSize, busy, load }
}

export async function allRows(path, params) {
  const rows = []
  let page = 1
  while (true) {
    const result = await request.get('/admin/' + path, { params: { ...params, per_page: 200, page } })
    rows.push(...result.data)
    if (page++ >= result.pagination.total_pages || !result.data.length) return rows
  }
}
