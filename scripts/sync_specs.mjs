#!/usr/bin/env node
// 도메인(정본) 자산군 llms-full.txt 를 받아 specs/<자산>.openapi.json 으로 변환한다 — 번들 새로고침.
//
// 정본: https://www.nhplug.com/openapi-docs/<자산>/llms-full.txt
//   🔴 2026-12-03 도메인 개정으로 자산군 openapi.json 이 폐지되고 llms-full.txt 가 필드 정본이 됐다.
//      MCP 서버(spec.ts)는 예전과 같은 OpenAPI 모양을 읽으므로, 여기서 그 모양으로 변환해 저장한다.
//
// 사용:
//   node scripts/sync_specs.mjs                         # specs/ 에 이미 있는 자산만 최신화
//   node scripts/sync_specs.mjs common krstock gbstock  # 지정 자산 받기(신규 추가 가능)
//   node scripts/sync_specs.mjs --out <dir> ...         # 다른 폴더에 써서 비교(A/B)할 때
//
// ⚠️ 받은 뒤 반드시 라이브 검증(현재가·잔고 A/B) 후 커밋할 것.
//    (도메인 재생성이 회귀할 수 있으므로 번들은 검증 게이트를 거쳐 반영)

import { readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const BASE = "https://www.nhplug.com/openapi-docs";
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 번들에서 뺄 API — 이유를 함께 적는다. 도메인 llms-full 에 남아 있어도 MCP 도구로는 노출하지 않는다.
 * 도메인에서 **이미 삭제된** API 도 여기 남겨 둔다 → 원본에 없어도 번들 `x-excluded` 에 기록되어,
 * 옛 지식을 가진 AI 가 부르면 서버가 「없는 API」 대신 대체 API 를 알려준다.
 * 🔴 삭제·종료 API 의 이유 문자열은 「종료」로 시작해야 한다 — SDK 일관성 검사가 이 목록을 「종료」로 찾아 읽는다.
 */
const EXCLUDED = {
  "/oauth2/token": "토큰 발급은 MCP 서버가 자동 처리한다 — 도구로 부르면 안 된다",
  // 2026-11-19 국내·해외주식 통합 손익 API 로 대체 — 기존 API 는 2026-12-20 삭제됨(261218 명세에서 빠짐 · 서버 404 IGW40401 확인).
  "/krstock/inquiry/v1/dailyPnl": "종료(2026-12-20 삭제됨) → /common/inquiry/v1/periodPnl",
  "/krstock/inquiry/v1/tradingPnl": "종료(2026-12-20 삭제됨) → /common/inquiry/v1/tradingPnl",
  "/krstock/inquiry/v1/dailyTradingPnl": "종료(2026-12-20 삭제됨) → /common/inquiry/v1/dailyTradingPnl",
  "/gbstock/inquiry/v1/periodPnl": "종료(2026-12-20 삭제됨) → /common/inquiry/v1/periodPnl",
  "/gbstock/inquiry/v1/periodPnlDetail": "종료(2026-12-20 삭제됨) → /common/inquiry/v1/periodPnlDetail",
};

/** 경로 규칙으로 만들 수 없는 operationId (도메인 명세의 이름을 그대로 유지). */
const OPERATION_ID_OVERRIDES = {
  "/n2/acctinfo": "commonAccountList",
  "/oauth2/token": "commonAuthIssueToken",
};

const TAGS = { order: "주문 (Order)", inquiry: "조회 (Inquiry)", quote: "시세 (Market Data)" };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** /krstock/quote/v1/currentPrice → krstockQuoteCurrentPrice (도메인 openapi.json 시절 이름과 같은 규칙) */
export function operationIdOf(path) {
  if (OPERATION_ID_OVERRIDES[path]) return OPERATION_ID_OVERRIDES[path];
  const p = path.split("/").filter(Boolean);
  return `${p[0]}${cap(p[1])}${cap(p[p.length - 1])}`;
}

/**
 * 「- 요청 `Input_0`: `필드`* 설명, `필드`(정수) 설명, …」 한 줄을 필드 목록으로 바꾼다.
 * 필드 시작은 「`이름`」 뒤에 `*`·`(정수|실수)`·공백이 오는 자리다. 설명 안의 `x=1` 같은 표기는 이름 규칙에 맞지 않아 걸리지 않는다.
 */
export function parseFields(line) {
  const body = line.replace(/^- 요청 `Input_0`:\s*/, "");
  const re = /(?:^|, )`([A-Za-z0-9_]+)`(\*)?(?:\((정수|실수)\))?(?=[ ,]|$)/g;
  const marks = [...body.matchAll(re)];
  return marks.map((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : body.length;
    const desc = body.slice(m.index + m[0].length, end).trim();
    return {
      name: m[1],
      required: m[2] === "*",
      type: m[3] === "정수" ? "integer" : m[3] === "실수" ? "number" : "string",
      description: desc,
    };
  });
}

/** llms-full 본문 → { header, ops[] } */
export function parseLlmsFull(text) {
  const lines = text.split(/\r?\n/);
  const header = lines.filter((l) => l.startsWith("> ")).map((l) => l.slice(2)).join("\n");
  const ops = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^### (.+?) — `(\w+) (\/[^`]+)`/);
    if (!h) continue;
    const op = { summary: h[1].trim(), method: h[2].toLowerCase(), path: h[3], description: "", env: [], fields: [] };
    for (let j = i + 1; j < lines.length && !lines[j].startsWith("### ") && !lines[j].startsWith("## "); j++) {
      const l = lines[j];
      if (l.startsWith("환경:")) op.env = (l.match(/환경:\s*([a-z,]+)/)?.[1] ?? "").split(",").filter(Boolean);
      else if (l.startsWith("- 요청 `Input_0`")) op.fields = parseFields(l);
      else if (!op.description && l.trim() && !l.startsWith("- ")) op.description = l.trim();
    }
    ops.push(op);
  }
  const rt = text.match(/^### 실시간 채널 \((\d+)개\)/m);
  return { header, ops, realtimeChannels: rt ? Number(rt[1]) : 0 };
}

/** 파싱 결과 → spec.ts 가 읽는 OpenAPI 모양 */
export function toOpenApi(domain, parsed, sourceUrl) {
  const paths = {};
  const skipped = [];
  const excluded = [];   // 서버가 「없는 API」 대신 이유·대체 API 를 알려 주도록 번들에 함께 남긴다
  for (const op of parsed.ops) {
    if (EXCLUDED[op.path]) {
      skipped.push(`${op.path} — ${EXCLUDED[op.path]}`);
      excluded.push({ operationId: operationIdOf(op.path), path: op.path, reason: EXCLUDED[op.path] });
      continue;
    }
    const properties = {};
    for (const f of op.fields) properties[f.name] = { type: f.type, description: f.description };
    const required = op.fields.filter((f) => f.required).map((f) => f.name);
    const segment = op.path.split("/").filter(Boolean)[1];
    paths[op.path] = {
      [op.method]: {
        operationId: operationIdOf(op.path),
        summary: op.summary,
        description: op.description,
        tags: TAGS[segment] ? [TAGS[segment]] : [],
        "x-environments": op.env,
        requestBody: { content: { "application/json": { schema: {
          type: "object",
          properties: { Input_0: { type: "object", properties, ...(required.length ? { required } : {}) } },
        } } } },
      },
    };
  }
  // 도메인 원본에서 이미 빠진(삭제된) API — 이 자산군 경로면 안내용으로 기록만 남긴다.
  for (const [path, reason] of Object.entries(EXCLUDED)) {
    if (path.startsWith(`/${domain}/`) && !excluded.some((e) => e.path === path)) {
      skipped.push(`${path} — ${reason} (원본에 없음 · 안내만 기록)`);
      excluded.push({ operationId: operationIdOf(path), path, reason });
    }
  }
  return {
    doc: {
      openapi: "3.0.3",
      info: { title: `NH Open API — ${domain}`, version: "llms-full", description: parsed.header },
      "x-source": sourceUrl,
      "x-converted-by": "nhplug-mcp scripts/sync_specs.mjs (llms-full.txt → OpenAPI 모양)",
      "x-realtime-channel-count": parsed.realtimeChannels,
      "x-excluded": excluded,
      paths,
    },
    skipped,
  };
}

async function fetchText(url) {
  // 도메인 서버 간 배포가 어긋나 간헐 404 가 난 적이 있다(2026-11-19) → 몇 번 다시 시도한다.
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(`${url}?v=${Date.now()}${i}`, { cache: "no-store" });
      if (res.ok) return await res.text();
    } catch { /* 다음 시도 */ }
  }
  return null;
}

function existingDomains(dir) {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".openapi.json")).map((f) => f.replace(/\.openapi\.json$/, ""));
  } catch {
    return [];
  }
}

async function syncOne(domain, outDir) {
  const url = `${BASE}/${domain}/llms-full.txt`;
  const text = await fetchText(url);
  if (!text) { console.error(`  ✗ ${domain}: 받지 못함 — ${url}`); return false; }
  const parsed = parseLlmsFull(text);
  if (parsed.ops.length === 0) { console.error(`  ✗ ${domain}: API 를 하나도 찾지 못함 — 형식이 바뀌었는지 확인. 저장하지 않음`); return false; }
  const noInput = parsed.ops.filter((o) => !o.fields.length && !EXCLUDED[o.path] && o.path !== "/n2/acctinfo");
  if (noInput.length) console.warn(`  ⚠ ${domain}: 입력 줄이 없는 API ${noInput.map((o) => o.path).join(", ")}`);
  const { doc, skipped } = toOpenApi(domain, parsed, url);
  writeFileSync(join(outDir, `${domain}.openapi.json`), JSON.stringify(doc, null, 2) + "\n");
  console.log(`  ✓ ${domain}.openapi.json (${Object.keys(doc.paths).length} ops · 실시간 ${parsed.realtimeChannels}채널)`);
  for (const s of skipped) console.log(`      제외: ${s}`);
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  const oi = args.indexOf("--out");
  const outDir = oi >= 0 ? args.splice(oi, 2)[1] : join(__dirname, "..", "specs");
  mkdirSync(outDir, { recursive: true });
  const domains = args.length ? args : existingDomains(join(__dirname, "..", "specs"));
  if (domains.length === 0) {
    console.error("specs/ 에 자산이 없습니다. 예: node scripts/sync_specs.mjs common krstock gbstock");
    process.exit(1);
  }
  console.log(`도메인 llms-full 에서 스펙 변환: ${domains.join(", ")} → ${outDir}`);
  let ok = true;
  for (const d of domains) ok = (await syncOne(d, outDir)) && ok;
  console.log(ok
    ? "\n완료 ✅  ⚠️ 커밋 전 라이브 검증(현재가·잔고 A/B)을 반드시 거치세요." +
      "\n        호출이 달라지는 변경(API 추가·삭제·입력·필수·타입)이면 버전을 올리세요: npm version patch --no-git-tag-version" +
      "\n        (사용자가 꼭 받아야 할 때만 — 설명문만 바뀌었으면 올리지 않음)"
    : "\n일부 실패 ✗  네트워크·자산명·형식 변경을 확인하세요.");
  // process.exit() 를 바로 부르면 Node 24(Windows)에서 fetch 핸들 정리 중 libuv assertion 이 난다 → 코드만 지정하고 자연 종료.
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
