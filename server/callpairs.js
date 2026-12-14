// callpairs.js — F7: تتبع اقتران المكالمات الثنائية مع TTL.
//
// السبب: قبل F7 كانت حالة الانشغال (callBusy) تُمسح فقط عند end/reject/disconnect.
// متصل يتخلّى عن الرنين (مهلة العميل) دون أن يبلّغ الخادم يترك الطرفين "مشغولين"
// للأبد، وتُسقط كل العروض اللاحقة بصمت. هنا نبقي الاقتران حياً بالنشاط (answer/
// ICE) ونكنس ما تجاوز TTL. إدخالات المكالمات الجماعية { peer: null, group: true }
// تُشارك نفس الخريطة ولا تُلمس هنا إطلاقاً.
//
// الوحدة لا تعرف المقابس ولا قاعدة البيانات — Map نقي + ساعة قابلة للحقن،
// فتُختبر سلوكياً بلا تشغيل خادم.

const CALL_PAIR_TTL_MS = 120000;

function createCallPairs({ ttlMs = CALL_PAIR_TTL_MS } = {}) {
  /** @type {Map<number, {peer: number|null, conversationId: number, at?: number, group?: boolean}>} */
  const map = new Map();

  /** تسجيل اقتران ثنائي جديد (الطرفان معاً ببصمة زمنية واحدة) */
  function set(aId, bId, conversationId, now = Date.now()) {
    map.set(aId, { peer: bId, conversationId, at: now });
    map.set(bId, { peer: aId, conversationId, at: now });
  }

  /** تجديد عمر اقتران ثنائي قائم عند نشاط فعلي (answer / ICE) */
  function touch(aId, bId, now = Date.now()) {
    for (const id of [aId, bId]) {
      const entry = map.get(id);
      if (entry && entry.peer != null) map.set(id, { ...entry, at: now });
    }
  }

  function clear(aId, bId) {
    map.delete(aId);
    map.delete(bId);
  }

  /**
   * كنس الاقترانات الميتة. لا يلمس إدخالات المكالمات الجماعية.
   * يعيد عدد الأزواج (لا الإدخالات) التي أُزيلت — للاختبار والمراقبة.
   */
  function sweep(now = Date.now()) {
    let removed = 0;
    for (const [id, entry] of map) {
      if (!entry || entry.peer == null) continue;
      if (now - (entry.at || 0) <= ttlMs) continue;
      const peer = entry.peer;
      map.delete(id);
      const peerEntry = map.get(peer);
      if (peerEntry && peerEntry.peer === id) map.delete(peer);
      removed++;
    }
    return removed;
  }

  return { map, ttlMs, set, touch, clear, sweep, has: (id) => map.has(id), get: (id) => map.get(id) };
}

module.exports = { createCallPairs, CALL_PAIR_TTL_MS };
