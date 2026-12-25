// 잘못된 입력에도 서버가 살아 있는지, 한도가 걸리는지 확인한다: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';

const PORT = 3941;
let srv;
before(async () => {
  srv = spawn(process.execPath, ['server.js'], { cwd: import.meta.dirname, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  await once(srv.stdout, 'data');
});
after(() => srv.kill());

const get = path => new Promise((ok, no) => request({ port: PORT, path }, r => { r.resume(); ok(r); }).on('error', no).end());
async function open(ip, headers) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { 'cf-connecting-ip': ip, ...headers } });
  const inbox = [], waiting = [];
  ws.on('message', d => { const m = JSON.parse(d); waiting.length ? waiting.shift()(m) : inbox.push(m); });
  ws.next = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise(r => waiting.push(r));
  ws.say = m => ws.send(JSON.stringify(m));
  await once(ws, 'open');
  return ws;
}
const evil = { toString: 1, valueOf: 1 };

test('이상한 주소에도 죽지 않는다', async () => {
  assert.equal((await get('//')).statusCode, 404);
  assert.equal((await get('/?room=ABCDEF')).statusCode, 200);
  assert.equal((await get('/three@0.160.0/build/three.module.min.js')).statusCode, 200);
  assert.equal((await get('/three@0.160.0/../../server.js')).statusCode, 404);
});

test('이상한 메시지에도 죽지 않고, 호스트는 정해진 메시지만 보낼 수 있다', async () => {
  const host = await open('1.1.1.1'), guest = await open('1.1.1.2');
  host.say({ t: 'create' });
  const { code } = await host.next();
  assert.match(code, /^[A-Z]{6}$/);
  guest.say({ t: 'join', code: evil });
  assert.equal((await guest.next()).t, 'err');
  guest.say({ t: 'join', code: code.toLowerCase() });
  assert.equal((await guest.next()).t, 'joined');
  assert.equal((await guest.next()).t, 'seats');
  assert.equal((await host.next()).t, 'seats');
  guest.say({ t: 'in', x: evil, z: 0.5 });
  assert.deepEqual(await host.next(), { t: 'in', seat: 1, x: 0, z: 0.5, j: false, r: false });
  guest.say({ t: 'pick', c: evil });
  assert.deepEqual(await host.next(), { t: 'pick', seat: 1, c: 0 });
  host.say({ t: 'created', code: 'X' });
  host.say({ t: 'lobby', picks: {} });
  assert.equal((await guest.next()).t, 'lobby');
  host.close();
  assert.equal((await guest.next()).t, 'closed');
  guest.close();
});

test('내부 IP는 로컬로 접속했을 때만 알려 준다', async () => {
  const lanFor = async host => {
    const ws = await open('4.4.4.4', { host });
    ws.say({ t: 'create' });
    const { lan } = await ws.next();
    ws.close();
    return lan;
  };
  const expected = Object.values(networkInterfaces()).flat()
    .filter(a => a.family === 'IPv4' && !a.internal).map(a => `http://${a.address}:${PORT}`);
  for (const h of ['localhost', '127.0.0.1', '[::1]']) assert.deepEqual(await lanFor(`${h}:${PORT}`), expected);
  assert.deepEqual(await lanFor('ming-mang-mong.jjoon.cloud'), []);
  assert.deepEqual(await lanFor('localhost.example.com'), []);
});

test('방 코드를 계속 틀리면 막는다', async () => {
  const ws = await open('2.2.2.2');
  for (let i = 0; i < 30; i++) { ws.say({ t: 'join', code: 'NOPE' }); assert.match((await ws.next()).msg, /찾을 수/); }
  ws.say({ t: 'join', code: 'NOPE' });
  assert.match((await ws.next()).msg, /너무 많이/);
  ws.close();
});

test('한 IP의 연결 수와 메시지 수를 제한한다', async () => {
  const all = [];
  for (let i = 0; i < 20; i++) all.push(await open('3.3.3.3'));
  const [code] = await once(await open('3.3.3.3'), 'close');
  assert.equal(code, 1013);
  const closed = once(all[0], 'close');
  all[0].on('error', () => {});
  for (let i = 0; i < 5001; i++) all[0].say({});
  await closed;
  all.forEach(w => w.terminate());
  assert.equal((await get('/')).statusCode, 200);
});
