// callpairs.js — F7: تتبع اقتران المكالمات الثنائية مع TTL.
//
// السبب: قبل F7 كانت حالة الانشغال (callBusy) تُمسح فقط عند end/reject/disconnect.
// متصل يتخلّى عن الرنين (مهلة العميل) دون أن يبلّغ الخادم يترك الطرفين "مشغولين"
// للأبد، وتُسقط كل العروض اللاحقة بصمت. هنا نبقي الاقتران حياً بالنشاط (answer/
// ICE) ونكنس ما تجاوز TTL. إدخالات المكالمات الجماعية { peer: null, group: true }
// تُشارك نفس الخريطة ولا تُلمس هنا إطلاقاً.
//
// F7.1 (من المراجعة): الاقتران المؤكَّد (وصل answer فعلاً) لا يخضع للـTTL —
// مكالمة حيّة تتجاوز دقيقتين بلا إشارات (بعد انتهاء trickle ICE) ما زالت
// مشغولة، وإنهاؤها يجب أن يُرحَّل. الـTTL يخص الرنين المهجور وحده.
//
// الوحدة لا تعرف المقابس ولا قاعدة البيانات — Map نقي + ساعة قابلة للحقن،
// فتُختبر سلوكياً بلا تشغيل خادم.

const CALL_PAIR_TTL_MS = 120000;

function createCallPairs({ ttlMs = CALL_PAIR_TTL_MS } = {}) {
  /** @type {Map<number, {peer: number|null, conversationId: number, at?: number, confirmed?: boolean, group?: boolean}>} */
  const map = new Map();

  /**
   * تسجيل اقتران ثنائي جديد (الطرفان معاً ببصمة زمنية واحدة).
   * أي اقتران قديم لأحد الطرفين يُحرَّر أولاً (بما فيه المؤكَّد) حتى لا يبقى
   * إدخال يتيم محصّن من الكنس يشير إلى طرف انتقل لمكالمة أخرى.
   */
  function set(aId, bId, conversationId, now = Date.now()) {
    for (const id of [aId, bId]) {
      const old = map.get(id);
      if (old && old.peer != null && map.get(old.peer)?.peer === id) map.delete(old.peer);
    }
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

  /**
   * تأكيد اقتران وصل فعلاً (يُستدعى عند ترحيل call:answer). المؤكَّد لا يُكنس
   * بالـTTL إطلاقاً — مكالمة حيّة قد تبقى ساعة بلا إشارات بعد ICE. تحريره
   * يكون فقط بـend/reject/disconnect كالسابق.
   */
  function confirm(aId, bId, now = Date.now()) {
    for (const id of [aId, bId]) {
      const entry = map.get(id);
      if (entry && entry.peer != null) map.set(id, { ...entry, at: now, confirmed: true });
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
      if (entry.confirmed) continue; // مكالمة مؤكدة: تُحرَّر بـend/reject/disconnect فقط
      if (now - (entry.at || 0) <= ttlMs) continue;
      const peer = entry.peer;
      map.delete(id);
      const peerEntry = map.get(peer);
      if (peerEntry && peerEntry.peer === id) map.delete(peer);
      removed++;
    }
    return removed;
  }

  return { map, ttlMs, set, touch, confirm, clear, sweep, has: (id) => map.has(id), get: (id) => map.get(id) };
}

module.exports = { createCallPairs, CALL_PAIR_TTL_MS };
