#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";
import { VERSION, startUpdateCheck } from "./update.js";

async function main() {
  const config = loadConfig();

  const server = new McpServer({
    name: "nhplug-mcp",
    version: VERSION,
  });

  registerTools(server, config);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // stdout 은 MCP 프로토콜 전용이므로 로그는 stderr 로만 출력
  console.error(
    `[nhplug-mcp] 시작됨 v${VERSION} · baseUrl=${config.baseUrl} · 조회 전용(주문 실행 없음)`
  );
  // 새 버전 확인은 연결 뒤 백그라운드에서 — 시작을 늦추지 않는다. 끄기: NHPLUG_UPDATE_CHECK=0
  startUpdateCheck(config.updateCheck);
}

main().catch((err) => {
  console.error("[nhplug-mcp] 치명적 오류:", err);
  process.exit(1);
});
