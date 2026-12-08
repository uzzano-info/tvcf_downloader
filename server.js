import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import handler from "./lib/handler.js";

// 플랫폼(Render 등)이 PORT 를 주면 그걸 쓰고, 로컬이면 3000.
const PORT = process.env.PORT || 3000;
const isLocal = !process.env.PORT; // 플랫폼 배포 시에는 브라우저 자동 실행 안 함

// --- 브라우저 탭을 모두 닫으면 서버(=맥 앱)도 스스로 종료 ---
// 페이지가 /api/alive 에 연결을 하나 열어 두므로, 연결 수 = 열린 탭 수.
// 탭이 0개이고 처리 중인 요청(조회·다운로드)도 없는 상태가 일정 시간 이어지면 종료한다.
// 맥 앱 런처(bash)는 Dock 의 '종료' 신호를 받지 못하므로 이 방식으로 앱을 닫는다.
// 로컬 실행에서만 켜짐. 터미널에서 API 만 테스트할 때는 AUTO_EXIT=0 으로 끈다.
const AUTO_EXIT = isLocal && process.env.AUTO_EXIT !== "0";
const FIRST_WAIT_MS = 60_000; // 앱 실행 직후: 브라우저가 열릴 때까지 기다리는 시간
const GRACE_MS = 10_000;      // 마지막 탭이 닫힌 뒤 기다리는 시간 (새로고침에 꺼지지 않도록)
let tabs = 0;                 // 열린 탭 수
let busy = 0;                 // 처리 중인 요청 수
let everConnected = false;    // 탭이 한 번이라도 연결됐는지
let idleSince = Date.now();   // 마지막으로 활동이 끝난 시각

// 탭 연결 유지용 (Server-Sent Events: 서버→브라우저 단방향 스트림. 탭이 닫히면 연결이 끊겨 바로 알 수 있다)
function keepAlive(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write(": connected\n\n");
  tabs++;
  everConnected = true;
  const ping = setInterval(() => res.write(": ping\n\n"), 30_000); // 연결 유지용 빈 메시지
  res.on("close", () => { clearInterval(ping); tabs--; idleSince = Date.now(); });
}

function app(req, res) {
  if (req.method === "GET" && req.url === "/api/alive") return keepAlive(res);
  busy++;
  // 다운로드 도중 탭이 닫혀도(응답 연결 끊김) 남은 작업 때문에 영영 안 꺼지는 일이 없도록,
  // 처리 완료 또는 연결 끊김 중 먼저 오는 쪽에서 '처리 끝'으로 센다.
  let done = false;
  const finish = () => { if (!done) { done = true; busy--; idleSince = Date.now(); } };
  res.on("close", finish);
  Promise.resolve(handler(req, res)).finally(finish);
}

if (AUTO_EXIT) {
  setInterval(() => {
    if (tabs > 0 || busy > 0) return;
    const wait = everConnected ? GRACE_MS : FIRST_WAIT_MS;
    if (Date.now() - idleSince >= wait) {
      console.log("브라우저 탭이 모두 닫혀 종료합니다.");
      shutdown();
    }
  }, 2_000).unref();
}

http.createServer(app).listen(PORT, () => {
  const urlStr = `http://localhost:${PORT}`;
  console.log(`\n🎬 영상 다운로더 실행 중 ▶ ${urlStr}\n   (종료하려면 Ctrl+C)\n`);
  if (isLocal && process.env.OPEN_BROWSER !== "0") openBrowser(urlStr);
});

// 종료 신호를 받으면 서버를 확실히 끝낸다.
// Puppeteer(tvcf 용 헤드리스 크롬)가 SIGTERM 처리기를 등록하면 Node 의 기본 종료 동작이 꺼져서,
// 크롬만 닫히고 서버는 남아 3000 포트를 계속 잡는 문제가 있었다 (맥 앱을 Dock 에서 종료할 때 발생).
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => shutdown());
}

// 종료 전 정리: 다운로드 도중 탭을 닫으면 ffmpeg·yt-dlp 가 계속 돌다가 임시 파일만 남기므로,
// 남은 자식 프로세스를 멈추고 끝나지 못한 임시 파일(tvcf_*.mp4, yt_*)을 지운다.
function shutdown() {
  try { execFileSync("pkill", ["-TERM", "-P", String(process.pid)]); } catch { /* 남은 자식 없음 */ }
  try {
    const tmp = os.tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (/^tvcf_[0-9a-f-]{36}\.mp4$/.test(name) || /^yt_[0-9a-f-]{36}$/.test(name)) {
        fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
      }
    }
  } catch { /* 정리 실패해도 종료는 진행 */ }
  process.exit(0);
}

// OS 기본 브라우저로 자동 열기
function openBrowser(u) {
  const cmd =
    process.platform === "darwin" ? "open" :
    process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", u] : [u];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    /* 자동 열기 실패해도 무시 (위 주소를 수동으로 열면 됨) */
  }
}
