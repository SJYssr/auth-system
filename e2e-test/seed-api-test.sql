-- test-api.js 预置数据：一条已知 softid 的应用
-- 真实的 text/plain 公告，不带 JSON 外层引号
-- SET NAMES 防止客户端默认 latin1 时中文被双重编码入库
SET NAMES utf8mb4;
INSERT INTO apps (softid, app_name, version, announcement, status, owner_id)
VALUES ('1460MREWAFMB3XQFEP', 'e2e-seed-app', '1.0.0', 'e2e公告', 'enabled', 1);
