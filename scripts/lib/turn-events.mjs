import { isDeepStrictEqual } from 'node:util';

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const methods = new Set(['thread/started','turn/started','turn/completed','item/started','item/completed']);
function requireEvidence(ok) {
  if (!ok) throw new Error('CLI turn events incomplete or inconsistent');
}

// 一時スレッドには再読できる履歴がない。起動した CLI の同一パイプ内だけで照合する。
export function turnEvents() {
  const threads = new Map();
  let invalid = false;
  let eventError = 0;
  let reads=0, stage=0;
  const counts=[0,0,0,0,0];
  function record(method, p) {
    if (!methods.has(method) || invalid) return;
    const threadId = method === 'thread/started' ? p?.thread?.id : p?.threadId;
    if (!id(threadId)) { invalid = true; return; }
    const t = threads.get(threadId) ?? { turns: new Map() };
    threads.set(threadId, t);
    if (method === 'thread/started') {
      if (t.started || p.thread.ephemeral !== true) invalid = true;
      t.started = true;
      return;
    }
    if (method === 'turn/started') {
      const turn = p.turn;
      if (!id(turn?.id) || turn.status !== 'inProgress' || t.active || t.turns.has(turn.id)) {
        invalid = true;
        return;
      }
      t.active = { id: turn.id, pending: new Map(), items: new Map() };
      t.turns.set(turn.id, t.active);
      return;
    }
    const active = t.active;
    if (!active || active.id !== (method === 'turn/completed' ? p.turn?.id : p.turnId)) {
      invalid = true;
      return;
    }
    if (method === 'turn/completed') {
      const items = [...active.items.values()];
      if (p.turn.status !== 'completed' || p.turn.error != null || active.pending.size || !items.length ||
          (p.turn.itemsView === 'full' && !isDeepStrictEqual(p.turn.items, items))) invalid = true;
      t.turns.set(active.id, { id: active.id, status: p.turn.status, items });
      t.active = null;
      return;
    }
    const item = p.item;
    if (!id(item?.id) || !id(item.type) || active.items.has(item.id)) { invalid = true; return; }
    const start = active.pending.get(item.id);
    if (method === 'item/started') {
      if (start) invalid = true;
      active.pending.set(item.id, item.type);
    } else {
      // 本文は完了通知だけから受け取る。開始済みの操作の欠落や型の入れ替えを許さない。
      if (start !== item.type) invalid = true;
      active.pending.delete(item.id);
      active.items.set(item.id, item);
    }
  }
  function read(threadId, thread) {
    const t = threads.get(threadId);
    reads++;
    stage=!t?.turns.size?1:t.active?2:thread?.id!==threadId?3:thread.ephemeral!==true?4:
      !Array.isArray(thread.turns)||thread.turns.length?5:0;
    requireEvidence(!invalid && t?.turns.size && !t.active && thread?.id === threadId && thread.ephemeral === true &&
      Array.isArray(thread.turns) && thread.turns.length === 0);
    return { ...thread, turns: [...t.turns.values()] };
  }
  function verify(observed) {
    stage=6;
    requireEvidence(!invalid && observed.length === threads.size && new Set(observed.map(t => t.id)).size === threads.size);
    for (const thread of observed) {
      const t = threads.get(thread.id);
      requireEvidence(t && !t.active && t.turns.size === thread.turns.length &&
        thread.turns.every(turn => t.turns.get(turn.id) === turn));
    }
  }
  return {
    record(method,p) {
      const i=[...methods].indexOf(method);
      if (i<0) return;
      counts[i]++;
      record(method,p);
      if (invalid && !eventError) eventError=i+1;
    },
    diagnostics:()=>[eventError,threads.size,...counts,reads,stage],
    participants:()=>[...threads.keys()],
    read, verify, clear: () => threads.clear()
  };
}
