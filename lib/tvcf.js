import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import puppeteer from "puppeteer";

// Vercel 등 ffmpeg 가 PATH 에 없는 환경에서는 동봉된 ffmpeg-static 바이너리를 쓰고,
// 그게 없으면 시스템 ffmpeg 로 폴백한다.
export const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || "ffmpeg";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

// ── Puppeteer 브라우저 인스턴스 (lazy, 재사용) ──
let _browser = null;

async function getBrowser() {
  if (_browser && _browser.connected) return _browser;
  _browser = await puppeteer.launch({
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
    ],
  });
  return _browser;
}

// Puppeteer 로 페이지를 열어 Cloudflare 챌린지를 통과하고 HTML + 쿠키를 가져온다.
async function fetchWithBrowser(pageUrl) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    // navigator.webdriver 속성 숨기기
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });

    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

    // Cloudflare 챌린지 통과 대기 (최대 15초)
    // 챌린지 페이지 title 이 "Just a moment..." 이므로, 그게 바뀔 때까지 대기한다.
    const maxWait = 15000;
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      const title = await page.title();
      if (title && !title.includes("Just a moment")) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    // 페이지 본문이 충분히 로드될 때까지 잠시 대기
    await new Promise((r) => setTimeout(r, 1500));

    const html = await page.content();
    const cookies = await page.cookies();
    return { html, cookies };
  } finally {
    await page.close();
  }
}

// tvcf 재생 페이지에서 스트림 정보와 제목을 추출한다.
export async function resolveStreams(pageUrl) {
  if (!/^https?:\/\/(www\.)?tvcf\.co\.kr\/play\//.test(pageUrl || "")) {
    throw new Error("tvcf.co.kr/play/ 형식의 URL이 아닙니다.");
  }

  // tvcf 서버는 가끔 화질 목록을 SD 하나만 내려준다 ("streams":{"SD":...} — HD·mobile 이 빠짐).
  // 페이지가 다 로드된 뒤에도 그대로라 기다려도 소용없고, 페이지를 다시 읽으면 대부분 HD 가 나온다.
  // (테스트: 20번 중 3번 발생, 60번 조회 중 2번은 세 번째 읽기에서야 HD 가 나옴) → HD 가 없으면 잠시 쉬었다가 최대 3번 더 읽고, 화질이 가장 많은 결과를 쓴다.
  const MAX_TRIES = 4;
  let html, cookies, streams = {};
  for (let t = 1; t <= MAX_TRIES; t++) {
    const got = await fetchWithBrowser(pageUrl);
    const s = parseStreams(got.html);
    if (t === 1 || Object.keys(s).length > Object.keys(streams).length) {
      ({ html, cookies } = got);
      streams = s;
    }
    if (streams.HD) break;
    if (t < MAX_TRIES) {
      console.log(`tvcf: 화질 목록에 HD 없음 [${Object.keys(s)}] → 다시 읽기 ${t}/${MAX_TRIES - 1}: ${pageUrl}`);
      await new Promise((r) => setTimeout(r, 1000 * t));
    }
  }
  if (Object.keys(streams).length === 0) {
    throw new Error("이 페이지에서 다운로드 가능한 영상 스트림을 찾지 못했습니다.");
  }

  const titleMatch =
    html.match(/og:title"\s+content="([^"]+)"/) || html.match(/<title>([^<]+)<\/title>/);
  let title = titleMatch ? titleMatch[1] : "tvcf_video";
  title = title.replace(/\s*\|\s*TVCF\s*$/i, "").trim() || "tvcf_video";

  // cf_clearance 쿠키를 ffmpeg 헤더에 전달하기 위해 보관
  const cfCookie = cookies.find((c) => c.name === "cf_clearance");
  const cookieStr = cfCookie ? `cf_clearance=${cfCookie.value}` : "";

  return { title, streams, pageUrl, cookieStr };
}

// 페이지 HTML 에서 화질별 m3u8 주소를 뽑는다.
// RSC 페이로드는 따옴표가 이스케이프(\") 되어 있을 수 있어 둘 다 매칭한다.
function parseStreams(html) {
  const streams = {};
  const re = /\\?"(HD|SD|mobile)\\?":\\?"(https:\/\/[^"\\]+\.m3u8)/g;
  let m;
  while ((m = re.exec(html))) {
    if (!streams[m[1]]) streams[m[1]] = m[2];
  }
  return streams;
}

export function safeName(s) {
  return s.replace(/[\/\\?%*:|"<>]/g, "_").replace(/\s+/g, "_").slice(0, 80);
}

// HLS(m3u8) → 일반(seekable, faststart) mp4 로 변환해 임시 파일 경로를 돌려준다.
// 한 번의 요청 안에서 변환까지 끝내므로 서버리스(인스턴스 간 상태 공유 X)에서도 안전하다.
export function convertToFile(m3u8, pageUrl, cookieStr) {
  return new Promise((resolve, reject) => {
    const file = path.join(os.tmpdir(), `tvcf_${randomUUID()}.mp4`);
    let headers = `Referer: ${pageUrl}\r\nUser-Agent: ${UA}\r\n`;
    if (cookieStr) headers += `Cookie: ${cookieStr}\r\n`;
    const args = [
      "-headers", headers,
      "-i", m3u8,
      "-c", "copy",
      "-bsf:a", "aac_adtstoasc",
      "-movflags", "faststart",
      "-y", file,
    ];
    const ff = spawn(FFMPEG, args);
    let err = "";
    ff.stderr.on("data", (d) => (err += d.toString()));
    ff.on("error", (e) =>
      reject(new Error(`ffmpeg 실행에 실패했습니다 (${e.code || e.message}).`))
    );
    ff.on("close", (code) => {
      if (code === 0 && fs.existsSync(file)) resolve(file);
      else { fs.rm(file, () => {}); reject(new Error("영상 변환에 실패했습니다. " + err.slice(-200))); }
    });
  });
}
