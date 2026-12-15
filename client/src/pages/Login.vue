<template>
  <div class="login-page" :style="loginBgUrl ? { backgroundImage: `url(${loginBgUrl})` } : {}">
    <div class="login-card">
      <template v-if="codes.length">
        <h2>保存备用恢复码</h2>
        <p>每个恢复码只能使用一次。丢失验证器时，输入恢复码即可重新绑定。请离线保存，离开本页后无法再次查看。</p>
        <pre class="codes">{{ codes.join('\n') }}</pre>
        <el-button class="full" type="primary" @click="finish">已安全保存，进入后台</el-button>
      </template>
      <el-form v-else-if="challenge" @submit.prevent="verify">
        <h2>{{ challenge.enroll ? '绑定身份验证器' : '两步验证' }}</h2>
        <template v-if="challenge.enroll">
          <p>用身份验证器扫描二维码，或手动输入下方密钥。请勿分享密钥或截图。</p>
          <img v-if="qr" class="qr" :src="qr" alt="身份验证器绑定二维码" />
          <code>{{ challenge.secret }}</code>
        </template>
        <p>{{ challenge.enroll ? '输入验证器显示的 6 位动态码。' : '输入验证器显示的 6 位动态码。设备丢失时可输入备用恢复码。' }}</p>
        <el-form-item>
          <el-input v-model.trim="code" autocomplete="one-time-code" maxlength="20" placeholder="动态码或恢复码" size="large" />
        </el-form-item>
        <el-button class="full" native-type="submit" type="primary" :loading="loading">确认验证</el-button>
        <el-button text class="back" :disabled="loading" @click="back">返回登录</el-button>
      </el-form>
      <template v-else>
      <h2>管理员登录</h2>
      <el-form ref="formRef" :model="form" :rules="rules" label-width="0" @keyup.enter="handleLogin">
        <el-form-item prop="username">
          <el-input v-model="form.username" placeholder="用户名" prefix-icon="User" size="large" />
        </el-form-item>
        <el-form-item prop="password">
          <el-input v-model="form.password" type="password" placeholder="密码" prefix-icon="Lock" show-password size="large" />
        </el-form-item>
        <el-form-item prop="captcha_code">
          <div class="captcha-row">
            <el-input v-model="form.captcha_code" placeholder="验证码" size="large" style="flex:1" />
            <img :src="captchaImage" class="captcha-img" @click="fetchCaptcha" title="点击刷新验证码" />
          </div>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" size="large" :loading="loading" @click="handleLogin" style="width: 100%;">
            登 录
          </el-button>
        </el-form-item>
      </el-form>
      </template>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { useAppStore } from '@/stores/modules/app'
import request from '@/utils/request'

const router = useRouter()
const store = useAppStore()

// 站点设置里的登录页背景图（后台「网站设置→图片设置」可配置），未配置时用默认纯色
const loginBgUrl = computed(() => {
  const url = String(store.initializeInfo?.website?.login_bg_url || '').trim()
  return /^https?:\/\//i.test(url) || url.startsWith('/') ? url : ''
})

const loading = ref(false)
const formRef = ref(null)
const captchaImage = ref('')
const captchaKey = ref('')
const form = reactive({ username: '', password: '', captcha_code: '' })
const rules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
  captcha_code: [{ required: true, message: '请输入验证码', trigger: 'blur' }]
}

const fetchCaptcha = async () => {
  try {
    const res = await request.get('/public/captcha')
    captchaImage.value = res.data.image
    captchaKey.value = res.data.key
  } catch { /* 验证码加载失败，点击刷新重试 */ }
}

const challenge = ref(null)
const qr = ref('')
const code = ref('')
const codes = ref([])

async function finish() {
  await store.initialize()
  if (!store.initializeInfo?.login_status?.is_logged_in) {
    ElMessage.error('未能建立登录会话，请检查 HTTPS 和浏览器 Cookie 设置')
    return
  }
  codes.value = []
  ElMessage.success('登录成功')
  await router.replace('/admin/dashboard')
}

async function accept(data) {
  form.password = ''
  code.value = ''
  qr.value = ''
  challenge.value = data.mfa_required ? data : null
  if (data.mfa_required) {
    if (data.enroll) {
      try {
        const qrCode = await import('qrcode')
        qr.value = await qrCode.toDataURL(data.uri, { width: 200, margin: 2 })
      } catch {
        ElMessage.warning('二维码加载失败，请在验证器中手动输入密钥')
      }
    }
    return
  }
  codes.value = data.recovery_codes || []
  if (!codes.value.length) await finish()
}

function back() {
  challenge.value = null
  code.value = qr.value = form.captcha_code = ''
  fetchCaptcha()
}

async function verify() {
  if (loading.value || !code.value) return
  try {
    loading.value = true
    const { data } = await request.post('/public/mfa', { challenge: challenge.value.challenge, code: code.value })
    await accept(data)
  } catch (error) {
    code.value = ''
    ElMessage.error(error.message || '验证失败')
  } finally {
    loading.value = false
  }
}

const handleLogin = async () => {
  if (loading.value || !formRef.value) return
  await formRef.value.validate()
  try {
    loading.value = true
    const response = await store.login({
      username: form.username,
      password: form.password,
      captcha_key: captchaKey.value,
      captcha_code: form.captcha_code
    })
    await accept(response.data)
  } catch (error) {
    fetchCaptcha()
    form.captcha_code = ''
    ElMessage.error(error.message || '登录失败')
  } finally {
    loading.value = false
  }
}

onMounted(() => { fetchCaptcha() })
</script>

<style scoped>
.login-page {
  min-height: 80vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f8fafc;
  background-size: cover;
  background-position: center;
}
.login-card {
  width: min(420px, 94vw);
  box-sizing: border-box;
  padding: clamp(20px, 5vw, 40px);
  background: #fff;
  border-radius: 12px;
  border: 1px solid #e5e7eb;
}
.login-card h2 {
  text-align: center;
  margin: 0 0 32px;
  font-size: 22px;
  color: #1f2937;
}
.login-card p { font-size: 14px; color: #475569; line-height: 1.65; }
.qr { display: block; width: 192px; margin: 0 auto; }
.full { width: 100%; }
.login-card .back { width: 100%; margin: 12px 0 0; }
.codes, code { display: block; background: #f1f5f9; color: #0f172a; border-radius: 8px; text-align: center; padding: 12px; overflow-wrap: anywhere; white-space: pre-wrap; line-height: 1.8; }
.captcha-row {
  display: flex;
  gap: 10px;
  align-items: center;
}
.captcha-img {
  height: 40px;
  width: 100px;
  border-radius: 6px;
  border: 1px solid #dcdfe6;
  cursor: pointer;
  flex-shrink: 0;
}
</style>
