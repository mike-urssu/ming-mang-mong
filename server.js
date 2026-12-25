// 온라인 방 서버: index.html을 서빙하고, 호스트 ↔ 게스트 메시지를 중계한다.
// 게임 시뮬레이션은 호스트 브라우저가 하고, 서버는 방 관리 + 릴레이만 한다.
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { WebSocketServer } from 'ws';

const PORT = +process.env.PORT || 3000;
// 초대 링크에 쓰는 고정 공개 주소. 다른 주소로 바꾸려면 PUBLIC_URL=... npm start (빈 값이면 접속한 주소 그대로)
const PUBLIC_URL = process.env.PUBLIC_URL ?? 'https://ming-mang-mong.jjoon.cloud';
const page = new URL('./index.html', import.meta.url);

// three.js는 직접 서빙한다 (주소에 버전이 있으니 영구 캐시). 버전을 올리면 index.html의 importmap도 같이 바꿀 것
const vendor = new Map(await Promise.all(['build/three.module.min.js', 'examples/jsm/geometries/RoundedBoxGeometry.js']
  .map(async f => [`/three@0.160.0/${f}`, await readFile(new URL(`./node_modules/three/${f}`, import.meta.url))])));

const server = createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0]; // new URL()은 '//' 같은 주소에서 예외를 던짐
    if (vendor.has(path)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
      return res.end(vendor.get(path));
    }
    if (path !== '/') return res.writeHead(404).end();
    const html = await readFile(page);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

const lanUrls = () => Object.values(networkInterfaces()).flat()
  .filter(a => a.family === 'IPv4' && !a.internal).map(a => `http://${a.address}:${PORT}`);

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const rooms = new Map(); // code -> { code, host, guests: Map<seat, ws>, started }
// 남용 방지 한도. 정상 플레이는 스냅샷 초당 약 30개, R을 누르고 있으면 화면 주사율만큼 보냄
const MAX_CONNS = 1000, MAX_CONNS_PER_IP = 20, MAX_MSGS_PER_10S = 5000, MAX_BAD_CODES_PER_MIN = 30, MAX_BACKLOG = 1024 * 1024;
const ips = new Map(); // ip -> { conns, bad: 최근 1분 동안 틀린 방 코드 수 }
// ponytail: cf-connecting-ip를 그대로 믿음. Cloudflare를 거치지 않고 접속할 수 있으면 속일 수 있음 → 그땐 원본 서버를 Cloudflare IP에만 열 것
const ipOf = req => req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress;
const num = v => typeof v === 'number' ? v : 0; // 객체를 숫자로 바꾸면 예외가 날 수 있음
const send = (ws, m) => {
  if (ws?.readyState !== 1) return;
  if (ws.bufferedAmount > MAX_BACKLOG) return ws.terminate(); // 받지 않는 연결에 계속 쌓이면 메모리가 샘
  ws.send(typeof m === 'string' ? m : JSON.stringify(m));
};
const newCode = () => {
  let c;
  do c = Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[randomInt(24)]).join(''); while (rooms.has(c));
  return c;
};
function broadcastSeats(r) {
  const seats = [0, ...[...r.guests.keys()].sort()];
  send(r.host, { t: 'seats', seats });
  for (const g of r.guests.values()) send(g, { t: 'seats', seats });
}

wss.on('connection', (ws, req) => {
  let room = null, seat = -1;
  const ip = ipOf(req), who = ips.get(ip) ?? { conns: 0, bad: 0 };
  ips.set(ip, who); who.conns++;
  ws.alive = true; ws.msgs = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {}); // 64KB 초과 등 → 처리 안 하면 프로세스가 죽음. 연결은 ws가 알아서 닫고 close가 정리함
  ws.on('message', raw => {
    if (ws.readyState !== 1) return;
    if (++ws.msgs > MAX_MSGS_PER_10S) return ws.terminate();
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'create' && !room) {
      room = { code: newCode(), host: ws, guests: new Map(), started: false }; seat = 0;
      rooms.set(room.code, room);
      // 내부 IP는 로컬로 접속했을 때만 알려 준다 (화면에서도 그때만 씀)
      const local = /^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(req.headers.host);
      send(ws, { t: 'created', code: room.code, url: PUBLIC_URL, lan: local ? lanUrls() : [] });
    } else if (m.t === 'join' && !room) {
      if (who.bad >= MAX_BAD_CODES_PER_MIN) return send(ws, { t: 'err', msg: '너무 많이 시도했어요. 1분 뒤에 다시 해 주세요' });
      const r = typeof m.code === 'string' && rooms.get(m.code.toUpperCase());
      if (!r) { who.bad++; return send(ws, { t: 'err', msg: '방을 찾을 수 없어요' }); }
      if (r.started) return send(ws, { t: 'err', msg: '이미 게임이 시작된 방이에요' });
      const free = [1, 2].find(s => !r.guests.has(s));
      if (!free) return send(ws, { t: 'err', msg: '방이 꽉 찼어요 (최대 3명)' });
      room = r; seat = free; r.guests.set(seat, ws);
      send(ws, { t: 'joined', seat, code: r.code, url: PUBLIC_URL });
      broadcastSeats(r);
    } else if (room && m.t === 'rtc') { // 음성 채팅 연결 정보 → 지정한 사람에게만
      send(m.to === 0 ? room.host : room.guests.get(m.to), { t: 'rtc', from: seat, d: m.d });
    } else if (room && seat === 0) { // 호스트 → 모든 게스트 (캐릭터 선택, 시작 신호, 스냅샷)
      if (!['lobby', 'start', 's'].includes(m.t)) return; // 서버가 보내는 메시지를 흉내 내지 못하게
      if (m.t === 'start') room.started = true;
      const s = JSON.stringify(m);
      for (const g of room.guests.values()) send(g, s);
    } else if (room && m.t === 'in') { // 게스트 입력 → 호스트
      send(room.host, { t: 'in', seat, x: num(m.x), z: num(m.z), j: !!m.j, r: !!m.r });
    } else if (room && m.t === 'pick') { // 게스트 캐릭터 선택 → 호스트 (중복 검사는 호스트가)
      send(room.host, { t: 'pick', seat, c: num(m.c) | 0 });
    }
  });
  ws.on('close', () => {
    if (!--who.conns && !who.bad) ips.delete(ip);
    if (!room) return;
    if (seat === 0) {
      for (const g of room.guests.values()) send(g, { t: 'closed' });
      rooms.delete(room.code);
    } else {
      room.guests.delete(seat);
      send(room.host, { t: 'left', seat });
      broadcastSeats(room);
    }
  });
  if (who.conns > MAX_CONNS_PER_IP || wss.clients.size > MAX_CONNS) ws.close(1013);
});

// Cloudflare가 조용한 연결을 끊지 않도록 30초마다 신호를 보낸다 (응답은 브라우저가 알아서 함)
// 지난 신호에 응답이 없으면 죽은 연결이니 정리한다
setInterval(() => wss.clients.forEach(c => { if (!c.alive) return c.terminate(); c.alive = false; c.ping(); }), 30_000);
setInterval(() => wss.clients.forEach(c => { c.msgs = 0; }), 10_000);
setInterval(() => ips.forEach((w, ip) => { w.bad = 0; if (!w.conns) ips.delete(ip); }), 60_000);

server.listen(PORT, () => {
  console.log(`Ming Mang Mong 서버 실행 중 → http://localhost:${PORT}`);
  if (PUBLIC_URL) console.log(`  초대 링크 주소 → ${PUBLIC_URL}`);
  for (const u of lanUrls()) console.log(`  같은 와이파이의 친구는 → ${u}`);
});
