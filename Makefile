# 常用开发命令：make <target>
.PHONY: help dev build test lint unit up down seed clean

help:
	@echo "dev    - 本地开发（后端 3000 + 前端 5173）"
	@echo "build  - 构建前端产物（client/dist）"
	@echo "test   - 运行 API 测试套件（需服务运行中，E2E_BASE 可覆盖地址）"
	@echo "lint   - 后端 ESLint 检查"
	@echo "unit   - 后端单元测试（纯函数，无需数据库）"
	@echo "up     - Docker 部署（先配置 .env 中的凭据和密钥，默认本机端口 3000）"
	@echo "down   - 停止并移除 Docker 栈（数据卷保留，-v 连同删除）"
	@echo "seed   - 导入 schema 到 compose 数据库（幂等）"

lint:
	npm run lint --prefix server

unit:
	npm test --prefix server

dev:
	cd server && npm run dev & cd client && npm run dev & wait

build:
	npm run build --prefix client

test:
	node e2e-test/test-card-flow.js
	@echo "提示：与 test-api 间隔 1 分钟以避开 /login 限流"

up:
	docker compose up -d --build

down:
	docker compose down

seed:
	docker compose exec -T db sh -c 'MYSQL_PWD="$$MYSQL_PASSWORD" mysql --default-character-set=utf8mb4 --user="$$MYSQL_USER" --database="$$MYSQL_DATABASE" < /docker-entrypoint-initdb.d/01-schema.sql'

clean:
	rm -rf client/dist
