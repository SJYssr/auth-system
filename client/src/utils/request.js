import axios from 'axios'
import { ElMessageBox } from 'element-plus'

const BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api/'

const sharedRequest = axios.create({
    baseURL: BASE_URL,
    withCredentials: true,
    headers: { 'X-Session-Mode': 'cookie' },
    timeout: 30000
})

let verifying = null
async function verifyOperator() {
    const { value } = await ElMessageBox.prompt('再次输入当前账号密码，确认后 3 分钟内可继续敏感操作。', '身份复核', {
        inputType: 'password',
        inputValidator: v => !!v || '请输入登录密码',
        confirmButtonText: '确认',
        cancelButtonText: '取消',
        closeOnClickModal: false
    }).catch(() => { throw new Error('已取消操作') })
    await sharedRequest.post('/admin/step-up', { password: value })
}

sharedRequest.interceptors.response.use(
    response => {
        const res = response.data
        if (res.success === false) {
            return Promise.reject(new Error(res.message || 'Error'))
        }
        return res
    },
    async error => {
        if (error.response?.status === 428 && error.response.data?.errcode === 'STEP_UP' &&
            error.config && !error.config._verified) {
            if (!verifying) verifying = verifyOperator().finally(() => { verifying = null })
            await verifying
            return sharedRequest({ ...error.config, _verified: true })
        }
        if (error.response && error.response.status === 401) {
            // 会话过期后回登录页。
            if (window.location.hash !== '#/') {
                window.location.hash = '#/'
                window.location.reload()
            }
        }
        // 403 保留当前会话，仅透出错误信息，
        // 否则普通管理员一次越权点击就会被整站登出
        // 非 2xx 时后端仍返回 { success:false, message } JSON，
        // 归一化为带友好文案的 Error，避免各页面显示 "Request failed with status code xxx"
        const data = error.response && error.response.data
        if (data && typeof data === 'object' && data.message) {
            const norm = new Error(data.message)
            norm.errcode = data.errcode
            norm.status = error.response.status
            return Promise.reject(norm)
        }
        return Promise.reject(error)
    }
)

export const createRequest = () => sharedRequest
export default sharedRequest
