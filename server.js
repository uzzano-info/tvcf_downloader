import http from "node:http";
import { spawn } from "node:child_process";
import handler from "./lib/handler.js";

// 플랫폼(Render 등)이 PORT 를 주면 그걸 쓰고, 로컬이면 3000.
const PORT = process.env.PORT || 3000;
const isLocal = !process.env.PORT; // 플랫폼 배포 시에는 브라우저 자동 실행 안 함

http.createServer(handler).listen(PORT, () => {
  const urlStr = `http://localhost:${PORT}`;
  console.log(`\n🎬 영상 다운로더 실행 중 ▶ ${urlStr}\n   (종료하려면 Ctrl+C)\n`);
  if (isLocal && process.env.OPEN_BROWSER !== "0") openBrowser(urlStr);
});

// 종료 신호를 받으면 서버를 확실히 끝낸다.
// Puppeteer(tvcf 용 헤드리스 크롬)가 SIGTERM 처리기를 등록하면 Node 의 기본 종료 동작이 꺼져서,
// 크롬만 닫히고 서버는 남아 3000 포트를 계속 잡는 문제가 있었다 (맥 앱을 Dock 에서 종료할 때 발생).
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => process.exit(0));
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
