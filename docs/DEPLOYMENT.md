# Render Deployment (Rasan)

> النشر مهمة المستخدم (لا وصول Render من بيئة الوكيل). هذا الملف يجهّز الإعداد فقط.

## 1) ما الذي يجهّزه الريبو

- `render.yaml`: Blueprint (Node web service، `numInstances: 1`، `autoDeploy: false`، `healthCheckPath: /health`، disk `rasan-data` 1GB على `/opt/render/project/src/data`).
- `.github/workflows/deploy-render.yml`: يطلق deploy hook بعد نجاح CI على `main`، ثم يتحقق أن `/health` يعيد نفس commit.
- `server/`: يقرأ `PORT`، `DATA_DIR`، `JWT_SECRET`، `ORIGIN` (CORS لـ Socket.IO). `RASAN_AGENTX_ENABLED` افتراضياً OFF.

## 2) Required Environment Variables (Render Dashboard / Blueprint)

| Var | Value | Notes |
|---|---|---|
| `NODE_ENV` | `production` | مضبوط في `render.yaml` |
| `JWT_SECRET` | (auto-generated) | 32+ bytes؛ مطلوب في production (`server/auth.js`) |
| `DATA_DIR` | `/opt/render/project/src/data` | مسار SQLite على القرص الدائم |
| `ORIGIN` | `https://your-site.onrender.com` | أصل HTTPS الحقيقي للخدمة (CORS/Socket.IO). يضبطه المستخدم في Dashboard |
| `IO_ORIGIN` | (اختياري، نفس ORIGIN) | الخادم يقرأ `ORIGIN` لـ Socket.IO؛ لا تضع قيمة مختلفة إلا لسبب واضح |
| `STATS_KEY` | (auto-generated) | اختياري لـ `/api/stats` |
| `FCM_SERVICE_ACCOUNT_JSON` / `FCM_CREDENTIALS` | (اختياري) | push فقط؛ بدونه الخدمة تعمل وباقي الميزات سليمة |
| `RASAN_AGENTX_ENABLED` | **لا تضبطه** | default OFF. لا تفعّل في beta الإنتاج |

> ملاحظة اسم: الكود يستخدم `DATA_DIR` (ليس `DATABASE_PATH`).

## 3) GitHub Secrets / Variables (for CI-triggered deploy)

| المكان | الاسم | القيمة |
|---|---|---|
| GitHub Secret | `RENDER_DEPLOY_HOOK` | من Render dashboard → Service → Settings → Deploy Hook |
| GitHub Variable | `RASAN_SITE_URL` | `https://your-site.onrender.com` (HTTPS) |

بدون `RENDER_DEPLOY_HOOK` سيفشل workflow النشر عمداً (لا تخطي صامت).

## 4) خطوات النشر (المستخدم)

1. Render dashboard → New → Blueprint → اربط `tibatechapp-ship-it/Rasan` (branch `main`).
2. راجع الإعدادات: plan starter، disk 1GB، `numInstances=1`، `autoDeploy=false`، health `/health`.
3. اضبط `ORIGIN` إلى أصل HTTPS النهائي (`https://<service>.onrender.com` أو دومينك). لا تضبط `RASAN_AGENTX_ENABLED`.
4. Deploy.
5. تحقق: `GET https://<service>.onrender.com/health` يعيد `{ ok: true, commit: "<sha>" }` ويطابق commit `main`.
6. انسخ Deploy Hook وضعه كـ GitHub secret `RENDER_DEPLOY_HOOK`.
7. اضبط GitHub variable `RASAN_SITE_URL` إلى نفس الأصل HTTPS.
8. الدفعات التالية: CI green على `main` → workflow يطلق hook → يتحقق من `/health` commit.

## 5) تحقق بعد النشر

- `GET /health` → `200` + `commit` يطابق SHA المنشور.
- `GET /` → الصفحة الرئيسية.
- تسجيل/دخول (حسابين) + محادثة 1:1 + WebSocket.
- نفّذ `docs/FIELD_CHECKLIST.md` على جهازين حقيقيين.

## 6) حدود/أمان

- SQLite + disk = **نسخة واحدة فقط** (`numInstances: 1`).
- لا تفعّل `RASAN_AGENTX_ENABLED` في الإنتاج.
- لا تضع أسرار في الريبو؛ الأسرار في Render/GitHub Secrets فقط.
