// 卡密授权系统 C# 客户端（.NET Standard 2.0+，仅标准库）
//
// 用法：
//   var client = new AuthClient("http://your-server:3000", "1460MREWAFMB3XQFEP");
//   var result = client.Login("Ab3xK9mPq2Rt5W", GetMac());
//   if (!result.Ok) throw new Exception($"[{result.Errcode}] {result.Message}");
//   Console.WriteLine("登录成功");
//
// 接口契约见仓库 docs/openapi.json。
using System;
using System.Collections.Generic;
using System.Net.Http;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading.Tasks;

namespace AuthSystem
{
    public class AuthException : Exception
    {
        public string Errcode { get; }

        private static readonly Dictionary<string, string> Messages = new Dictionary<string, string>
        {
            ["-1001"] = "参数缺失或格式错误",
            ["-1002"] = "认证失败（请重新登录）",
            ["-1004"] = "卡密不存在",
            ["-1005"] = "卡密已过期",
            ["-1006"] = "卡密已禁用",
            ["-1007"] = "应用不存在或已下架",
            ["-1008"] = "版本不匹配，需强制更新",
            ["-1009"] = "服务器内部错误",
            ["-1010"] = "机器码不匹配",
            ["-1011"] = "卡密已在其他设备登录",
            ["-1012"] = "管理员激活配额已满",
        };

        public TimeSpan RetryAfter { get; }
        public AuthException(string errcode, TimeSpan? retryAfter = null)
            : base($"[{errcode}] {(Messages.TryGetValue(errcode, out var m) ? m : "未知错误")}")
        {
            Errcode = errcode;
            RetryAfter = retryAfter ?? TimeSpan.Zero;
        }
    }

    public class LoginResult
    {
        public bool Ok { get; internal set; }
        public string Token { get; internal set; }
        public string Errcode { get; internal set; }
        public string Message { get; internal set; }
    }

    public sealed class AuthClient : IDisposable
    {
        private readonly HttpClient _http;
        private readonly string _softid;

        public string Token { get; private set; }

        public AuthClient(string baseUrl, string softid)
        {
            if (string.IsNullOrEmpty(softid) || !System.Text.RegularExpressions.Regex.IsMatch(softid, @"\A[A-Za-z0-9]{18}\z"))
                throw new ArgumentException("softid 必须为 18 位字母数字");
            _softid = softid;
            _http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = new Uri(baseUrl.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(10) };
        }

        private async Task<string> SendAsync(string path, string json)
        {
            try
            {
                using var content = new StringContent(json, Encoding.UTF8, "application/json");
                using var resp = await _http.PostAsync(path, content).ConfigureAwait(false);
                if (!resp.IsSuccessStatusCode)
                    throw new AuthException("-1009", resp.Headers.RetryAfter?.Delta);
                return await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
            }
            catch (HttpRequestException) { throw new AuthException("-1009"); }
            catch (TaskCanceledException) { throw new AuthException("-1009"); }
        }

        private async Task<Response> PostAsync(string path, string json)
        {
            var body = await SendAsync(path, json).ConfigureAwait(false);
            try
            {
                using var stream = new MemoryStream(Encoding.UTF8.GetBytes(body));
                return (Response)new DataContractJsonSerializer(typeof(Response)).ReadObject(stream)
                    ?? throw new AuthException("-1009");
            }
            catch (SerializationException) { throw new AuthException("-1009"); }
        }

        /// <summary>卡密登录。成功后 Token 保存在实例属性。</summary>
        public async Task<LoginResult> Login(string card, string mac, string version = null)
        {
            var json = !string.IsNullOrWhiteSpace(version)
                ? $"{{\"Softid\":\"{_softid}\",\"Card\":\"{Escape(card)}\",\"Mac\":\"{Escape(mac)}\",\"Version\":\"{Escape(version)}\"}}"
                : $"{{\"Softid\":\"{_softid}\",\"Card\":\"{Escape(card)}\",\"Mac\":\"{Escape(mac)}\"}}";
            var data = await PostAsync("login", json);
            if (!string.IsNullOrEmpty(data.Token))
            {
                Token = data.Token;
                return new LoginResult { Ok = true, Token = Token };
            }
            var errcode = data.Errcode ?? "-1009";
            return new LoginResult { Ok = false, Errcode = errcode, Message = new AuthException(errcode).Message };
        }

        public async Task HeartbeatAsync(string card)
        {
            RequireToken();
            await CheckHeartbeatAsync(TokenPayload(card)).ConfigureAwait(false);
        }

        private async Task CheckHeartbeatAsync(string payload)
        {
            var data = await PostAsync("heartbeat", payload).ConfigureAwait(false);
            if (data.Errcode == null && data.Result != "1") throw new AuthException("-1009");
            if (data.Errcode != null) throw new AuthException(data.Errcode);
        }

        public async Task HeartbeatWithRetryAsync(string card)
        {
            RequireToken();
            var original = Token;
            var payload = TokenPayload(card);
            for (var n = 0; ; n++)
            {
                if (Token != original) throw new AuthException("-1002");
                try
                {
                    await CheckHeartbeatAsync(payload).ConfigureAwait(false);
                    return;
                }
                catch (AuthException e) when (e.Errcode == "-1009" && n < 3 && e.RetryAfter.TotalSeconds <= 30)
                {
                    var wait = Math.Max(1000 << n, e.RetryAfter.TotalMilliseconds);
                    await Task.Delay((int)wait + (Guid.NewGuid().GetHashCode() & 255)).ConfigureAwait(false);
                }
            }
        }

        public async Task LogoutAsync(string card)
        {
            if (Token == null) return;
            await PostAsync("logout", TokenPayload(card));
            Token = null;
        }

        public async Task<string> ExpiryAsync(string card)
        {
            RequireToken();
            var data = await PostAsync("expiry", TokenPayload(card));
            if (data.Errcode != null) throw new AuthException(data.Errcode);
            return data.ExpiresAt ?? "";
        }

        public async Task<string> LatestVersionAsync()
        {
            var data = await PostAsync("version", $"{{\"Softid\":\"{_softid}\"}}");
            return data.Version ?? "1.0.0";
        }

        public Task<string> AnnouncementAsync() =>
            SendAsync("announcement", "{\"Softid\":\"" + _softid + "\"}");

        private string TokenPayload(string card) =>
            $"{{\"Softid\":\"{_softid}\",\"Card\":\"{Escape(card)}\",\"Token\":\"{Escape(Token ?? "")}\"}}";

        private void RequireToken()
        {
            if (Token == null) throw new AuthException("-1002");
        }

        private static string Escape(string s)
        {
            var result = new StringBuilder();
            foreach (var c in s)
            {
                if (c < 32) result.Append("\\u").Append(((int)c).ToString("x4"));
                else
                {
                    if (c == '"' || c == '\\') result.Append('\\');
                    result.Append(c);
                }
            }
            return result.ToString();
        }

        public void Dispose() => _http.Dispose();

        [DataContract]
        private class Response
        {
            [DataMember(Name="token")] public string Token { get; set; }
            [DataMember(Name="errcode")] public string Errcode { get; set; }
            [DataMember(Name="result")] public string Result { get; set; }
            [DataMember(Name="version")] public string Version { get; set; }
            [DataMember(Name="expires_at")] public string ExpiresAt { get; set; }
        }
    }
}
