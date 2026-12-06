import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { turnEvents } from './turn-events.mjs';

async function groupStopped(pid) {
  // SIGKILL が届いた後も短時間は実行中の子が見える。親の終了だけで回収済みにしない。
  const deadline = performance.now() + 1000;
  do {
    try { process.kill(-pid,0); }
    catch (error) { return error.code === 'ESRCH'; }
    await pause(20);
  } while (performance.now() < deadline);
  if (process.platform !== 'linux') return false;
  // PID 1 が孤児をまだwaitしていない場合、所有セッションの全プロセスがゾンビなら実行は終了している。
  const snapshot = spawnSync('/bin/ps',['--sid',String(pid),'--no-headers','-o','stat'],{
    encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{LC_ALL:'C'},timeout:500,maxBuffer:8192
  });
  const states = snapshot.stdout?.trim().split(/\s+/) ?? [];
  if (!snapshot.error && snapshot.status === 0 && states.length && states.every(state => state.startsWith('Z'))) return true;
  try { process.kill(-pid,0); } catch (error) { return error.code === 'ESRCH'; }
  return false;
}

// A fresh trusted CLI process owns every thread ID returned over this pipe.
// Only a bounded subset of replies leaves the verifier. No transcript is logged.
export function openCodex({ executable, cwd, env, config, deadline, idleMs, inspectItem }) {
  if (idleMs !== undefined && (!Number.isSafeInteger(idleMs) || idleMs <= 0 || idleMs > 2147483647))
    throw new Error('invalid idle interval');
  if (!(deadline === null && idleMs !== undefined) && !Number.isFinite(deadline)) throw new Error('invalid deadline');
  const hardStop = deadline === null && idleMs !== undefined ? Infinity : deadline;
  const limit = now => idleMs === undefined ? hardStop : Math.min(hardStop, now + idleMs);
  let stopAt = limit(Date.now());
  if (!Number.isFinite(stopAt) || stopAt <= Date.now()) throw new Error('deadline reached');
  const args = ['app-server', '--listen', 'stdio://', '--strict-config'];
  for (const value of config) args.push('-c', value);
  const child = spawn(executable, args, { cwd, env, windowsHide: true, detached:process.platform!=='win32',stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(), finished = new Map(), waits = new Map(), usage = new Map();
  const events = turnEvents();
  let sequence = 0, bytes = 0, failure, closing, exitSeen=false, stopRequested=false, stopFailed=false;
  const exited = once(child, 'close').catch(() => []);
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
  function fail(reason) {
    if (failure) return;
    failure = reason instanceof Error ? reason : new Error(reason);
    if (reason==='CLI pipe closed' || reason==='CLI closed before pending request completed') {
      failure.code='HARNESS_INFRASTRUCTURE_FAILURE'; failure.retryable=true;
    }
    for (const p of [...pending.values(), ...waits.values()]) p.reject(failure);
    pending.clear(); waits.clear();
  }
  function kill() {
    if (!child.pid || stopRequested) return;
    stopRequested=true;
    if (process.platform === 'win32') {
      // 親が先に終了すると taskkill /T の起点を失う。古い PID を再使用しない。
      if (exitSeen || child.exitCode !== null || child.signalCode !== null) {
        stopFailed = true;
        return;
      }
      const stopped=spawnSync(path.join(process.env.SystemRoot,'System32','taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      if (stopped.error || stopped.status!==0) stopFailed=true;
    } else {
      try { process.kill(-child.pid,'SIGKILL'); }
      catch(e) { if(e.code!=='ESRCH') stopFailed=true; }
    }
  }
  function expire() { fail('CLI deadline reached'); kill(); }
  let timeout = setTimeout(expire, stopAt - Date.now());
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) { fail('CLI output limit reached'); kill(); }
  });
  child.stderr.resume(); // May contain credentials, paths, prompts or service response bodies.
  child.stdin.on('error', () => fail('CLI pipe closed'));
  child.on('error', () => fail('CLI failed to start'));
  child.once('exit', () => { kill(); fail('CLI closed before pending request completed'); });
  child.on('close', () => { exitSeen=true; clearTimeout(timeout); fail('CLI closed before pending request completed'); });
  output.on('line', line => {
    if (failure && !inspectItem) return;
    let msg;
    try { msg = JSON.parse(line); } catch { fail('invalid CLI frame'); kill(); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { fail('invalid CLI frame'); kill(); return; }
    // 履歴の取得やターンの成否を待たず、終了中のバッファに残った通知も検査する。
    if (inspectItem && msg.method==='item/completed' && msg.params?.item) {
      try { inspectItem(msg.params.item); }
      catch (error) { fail(error); kill(); return; }
    }
    // 停止は待たせない。既に届いた累積利用量は終了処理が終わるまで回収する。
    if (msg.method==='thread/tokenUsage/updated' && msg.id===undefined) {
      if (typeof msg.params?.threadId !== 'string') { fail('invalid CLI frame'); kill(); return; }
      usage.set(msg.params.threadId, msg.params.tokenUsage?.total);
    }
    if (failure) return;
    const now = Date.now();
    if (now >= stopAt) { expire(); return; }
    if (msg.id === undefined) {
      events.record(msg.method, msg.params);
      // 検証済みのターン開始・項目完了・ターン完了だけを進捗とする。
      if (idleMs !== undefined && ['turn/started','item/completed','turn/completed'].includes(msg.method) &&
          events.diagnostics()[0] === 0 && !closing && !stopRequested) {
        stopAt = limit(now);
        clearTimeout(timeout);
        timeout = setTimeout(expire, stopAt - now);
      }
    }
    if (msg.method && msg.id !== undefined) {
      // No tool approvals, account refresh escalation, connectors, or interactive fallbacks.
      send({ id: msg.id, error: { code: -32601, message: 'client operation unavailable' } });
    } else if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(p.method + ' rejected (' + msg.error.code + ')'));
      else p.resolve(msg.result);
    } else if (msg.method === 'turn/completed') {
      if (typeof msg.params?.threadId !== 'string' || typeof msg.params.turn?.id !== 'string') {
        fail('invalid CLI frame'); kill(); return;
      }
      const k = msg.params.threadId + '/' + msg.params.turn.id;
      finished.set(k, msg.params.turn.status);
      if (waits.has(k)) { waits.get(k).resolve(msg.params.turn.status); waits.delete(k); }
    }
  });
  function call(method, params) {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    return new Promise((resolve,reject) => { pending.set(id,{ resolve,reject,method }); send({ id,method,params }); });
  }
  return {
    call, usage, diagnostics:events.diagnostics,participants:events.participants,
    async readObservedThread(threadId) {
      const reply = await call('thread/read',{threadId,includeTurns:false});
      return events.read(threadId, reply?.thread);
    },
    verifyObservedThreads: events.verify,
    async initialize() {
      await call('initialize', { clientInfo: { name: 'harness_checks', title: 'Harness checks', version: '0.1.0' },
        capabilities: { experimentalApi: true } });
      send({ method: 'initialized' });
    },
    waitTurn(threadId, turnId) {
      const k = threadId + '/' + turnId;
      if (failure) return Promise.reject(failure);
      if (finished.has(k)) return Promise.resolve(finished.get(k));
      return new Promise((resolve,reject) => waits.set(k,{ resolve,reject }));
    },
    async close() {
      if (!closing) closing = (async () => {
        // 正常応答直後の短命な補助プロセスが taskkill /T の列挙中に終了する競合を避ける。
        // 期限切れは即時停止し、終了値や親の先行終了の扱いは変えない。
        if (process.platform==='win32' && !failure && !stopRequested && stopAt-Date.now()>650) await pause(600);
        kill();
        child.stdin.end();
        let wake;
        try {
          await Promise.race([exited,new Promise((_,reject)=>{wake=setTimeout(()=>reject(new Error('CLI cleanup unconfirmed')),5000);})]);
          if (stopFailed || (child.pid && process.platform !== 'win32' && !await groupStopped(child.pid)))
            throw new Error('CLI cleanup unconfirmed');
        } finally {
          clearTimeout(wake);clearTimeout(timeout);output.close();events.clear();
          if (!exitSeen) { child.unref();child.stdout.destroy();child.stderr.destroy();child.stdin.destroy(); }
        }
      })();
      return closing;
    }
  };
}
