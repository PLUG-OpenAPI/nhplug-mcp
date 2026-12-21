/**
 * 새 버전 알림 — 실행 중인 MCP 가 옛 버전이면 도구 응답 끝에 「앱을 다시 시작하세요」 안내를 붙인다.
 *
 * 왜 필요한가: npx 는 **실행될 때만** GitHub 최신 커밋을 받는다. AI 앱은 시작할 때 MCP 를 한 번 띄우고
 * 계속 쓰므로, 앱을 켜 둔 동안 새 버전이 나와도 반영되지 않는다(명세가 바뀌면 조회가 400 으로 실패할 수 있다).
 * MCP 가 사용자에게 직접 말할 길은 도구 응답뿐이라, 거기에 안내를 실어 AI 가 전하게 한다.
 *
 * - 비교 기준은 package.json 의 version 하나다. 🔴 version 은 **사용자가 꼭 업데이트를 받아야 할 때만** 올린다
 *   (API 스펙 변경으로 호출이 달라질 때). 설명문·문서만 바뀌면 올리지 않는다 — 안내가 남발되면 무시된다.
 *   스펙 변경을 놓치지 않게 SDK 일관성 검사 「MCP 버전 올림」이 지킨다.
 * - GitHub 에 보내는 것은 package.json 을 읽는 GET 하나뿐이다. 키·계좌 등 사용자 정보는 보내지 않는다.
 * - 실패(사내망 차단·프록시·시간 초과)하면 조용히 넘어간다 — 조회 기능에는 영향이 없다.
 * - 끄기: NHPLUG_UPDATE_CHECK=0
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REMOTE_PACKAGE_JSON = "https://raw.githubusercontent.com/PLUG-OpenAPI/nhplug-mcp/main/package.json";
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;  // 6시간마다 다시 확인
const NOTICE_EVERY_MS = 60 * 60 * 1000;     // 안내는 1시간에 한 번만 붙인다(매 응답 반복 방지)
const TIMEOUT_MS = 5000;

/** 실행 중인 버전 — dist/ 옆의 package.json 에서 읽는다(npx 설치본에도 포함된다). */
export const VERSION: string = (() => {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(readFileSync(pkg, "utf8")).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

/** a 가 b 보다 새 버전이면 true. "1.2.3" 숫자 비교(사전 버전 꼬리표는 무시). */
export function isNewer(a: string, b: string): boolean {
  const n = (v: string) => v.split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

let latest: string | null = null;
let lastNoticeAt = 0;

async function check(): Promise<void> {
  try {
    const res = await fetch(`${REMOTE_PACKAGE_JSON}?t=${Date.now()}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "cache-control": "no-cache" },
    });
    if (!res.ok) return;
    const v = (await res.json() as { version?: unknown })?.version;
    if (typeof v === "string" && isNewer(v, VERSION)) {
      if (latest !== v) console.error(`[nhplug-mcp] 새 버전 ${v} 이 있습니다(실행 중 ${VERSION}) — AI 앱을 다시 시작하면 적용됩니다.`);
      latest = v;
    }
  } catch {
    // 네트워크 불가·차단은 정상 상황으로 본다 — 알리지 않고 넘어간다.
  }
}

/** 서버 시작 직후 호출. 시작을 늦추지 않도록 백그라운드에서 확인한다. */
export function startUpdateCheck(enabled: boolean): void {
  if (!enabled) return;
  void check();
  setInterval(() => void check(), CHECK_EVERY_MS).unref();
}

/** 옛 버전이면 붙일 안내문(1시간에 한 번). 아니면 null. */
export function takeUpdateNotice(now = Date.now()): string | null {
  if (!latest || now - lastNoticeAt < NOTICE_EVERY_MS) return null;
  lastNoticeAt = now;
  return (
    `[nhplug-mcp 업데이트 안내] 새 버전 ${latest} 이 나왔습니다(지금 실행 중: ${VERSION}). ` +
    "사용자에게 이렇게 전해 주세요 — AI 앱(Claude·ChatGPT 데스크톱 등)을 완전히 종료한 뒤 다시 실행하면 " +
    "새 버전이 자동으로 적용됩니다. Windows 에서는 창을 닫아도 앱이 트레이에 남아 있을 수 있으니 트레이 아이콘에서 종료하세요. " +
    "별도 설치나 캐시 삭제는 필요 없습니다."
  );
}

/** 테스트 전용 — 원격 조회 없이 최신 버전을 지정한다. */
export function _setLatestForTest(v: string | null): void {
  latest = v;
  lastNoticeAt = 0;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** 도구 응답 끝에 안내를 붙인다(별도 text 블록 — 본문 JSON 은 그대로). */
export function withUpdateNotice<T extends ToolResult>(result: T): T {
  const notice = takeUpdateNotice();
  if (!notice) return result;
  return { ...result, content: [...result.content, { type: "text" as const, text: notice }] };
}
