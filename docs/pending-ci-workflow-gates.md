# بوابات CI المعلّقة — جاهزة للنسخ (2026-12-05)

تعديلان على ملفات `.github/workflows/` تعذّر رفعهما آلياً: تطبيق GitHub الموصول
يملك صلاحية **Contents: write** فقط، وتعديل ملفات الـworkflows يتطلب صلاحية
**Workflows: write** (403: `Resource not accessible by integration`).

## 1) `.github/workflows/ci.yml` — استبدل الملف كاملاً بالمحتوى التالي

```yaml
name: ci
on:
  push: { branches: [main] }
  pull_request:

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24, 26]
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v7
        with:
          node-version: ${{ matrix.node }}
          cache: npm

      # Fail closed: a missing package.json / test script is an ERROR, never a silent skip.
      - name: Verify the test surface exists
        run: |
          test -f package.json || { echo "package.json missing"; exit 1; }
          node -e "const s=require('./package.json').scripts||{}; if(!s.test){console.error('no test script');process.exit(1)}"

      - name: Install
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
          # P6: اختبارات auth.js التشغيلية تستورد server/auth.js فعلياً — اعتماديات
          # الخادم (jsonwebtoken/bcryptjs/...) تُثبّت أيضاً وإلا فشل الاختبار في CI فقط
          # بMODULE_NOT_FOUND (محلياً server/node_modules موجود).
          if [ -f server/package-lock.json ]; then npm ci --prefix server --no-audit --no-fund; else npm install --prefix server --no-audit --no-fund; fi

      # بوابة ثغرات التبعيات: High/Critical تُفشل الوظيفة (fail-closed).
            # سلسلة الخادم مُراجعَة بعد ترقية multer إلى 2.x في هذا الالتزام.
      - name: Audit npm dependencies (high and critical)
        run: |
          npm audit --audit-level=high
          npm audit --prefix server --audit-level=high

      - name: Lint
        run: npm run lint

      - name: Test
        run: npm test

      # وحدات الويب (web/*.test.mjs) بنمط node:test — vitest.config.js
      # يستثنيها صراحةً، و«npm test» لا يغطيها؛ كانت تعمل محلياً فقط عبر
      # «npm run test:web» فتبقى بلا حارس في CI. هذه الخطوة تجعلها حاجزاً
      # في CI كما هي في verify.
      - name: Test: web units (node --test)
        run: npm run test:web

      # Full-history scan instead of push-range scans: gitleaks-action computes
      # <oldest-new-commit>^..<head>, which crashes ("unknown revision") when a
      # push introduces a root commit - git subtree add --squash creates exactly
      # such a parentless commit (see sila/). Docker keeps the tool pinned and
      # the scan exhaustive; exit 1 on any leak keeps the fail-closed contract.
      - name: Secrets
        run: |
          docker run --rm -v "$PWD:/repo:ro" ghcr.io/gitleaks/gitleaks:latest \
            detect --source="/repo" --no-banner --redact --verbose

  # موديول صلة (sila/) وصل عبر git subtree وله package.json مستقل — بدون هذه
  # الوظيفة كان كوده يُدمج بلا أي اختبار في الـ CI الجذري.
  sila:
    name: sila (node)
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: sila
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: "24"
          cache: npm
          cache-dependency-path: sila/package-lock.json

      - name: Verify the test surface exists
        run: |
          test -f package.json || { echo "sila/package.json missing"; exit 1; }
          node -e "const s=require('./package.json').scripts||{}; if(!s.test){console.error('no test script in sila');process.exit(1)}"

      - name: Install
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

      - name: Lint
        run: npm run lint

      - name: Test
        run: npm test

      - name: Build
        run: npm run build

  # تطبيقا Flutter: mobile (تطبيق رسن) و sila/flutter_app (موديول صلة).
  flutter:
    name: flutter (${{ matrix.app }})
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        app: [mobile, sila/flutter_app]
    defaults:
      run:
        working-directory: ${{ matrix.app }}
    steps:
      - uses: actions/checkout@v7
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
          cache: true

      # ملفات المنصات (android/ ios/) مرفوعة إلى Git ضمن PR #14 —
      # flutter create . لا يجوز تشغيلها هنا إطلاقاً: هي أداة تهيئة
      # تُستخدم مرة واحدة عند بدء المشروع، وتشغيلها في كل build يعيد
      # توليد widget_test.dart ويكسر التخصيصات اليدوية. نتحقق فقط من
      # وجود المجلدات (mobile فقط — sila/flutter_app وحدة صلة بلا
      # مجلدات منصات).
      - name: Verify platform folders exist
        if: matrix.app == 'mobile'
        run: |
          test -d android || (echo "android/ missing" && exit 1)
          test -d ios || (echo "ios/ missing" && exit 1)

      - name: Pub get
        run: flutter pub get

      # أخطاء الكود تُفشل الخطوة؛ الملاحظات الأسلوبية (info/warning) لا تُفشل.
      - name: Analyze
        run: flutter analyze --no-fatal-infos --no-fatal-warnings

      - name: Test
        run: flutter test
```

### ما الذي يضيفه هذا الملف (3 بوابات)

1. **16 اختبار وحدة ويب في CI** — `vitest.config.js` يستثني `**/web/*.test.mjs` صراحةً،
   و`ci.yml` كان ينفّذ `npm run lint` + `npm test` فقط؛ أي أن اختبارات
   `web/session.test.mjs` و`web/export.test.mjs` كانت تعمل محلياً عبر `npm run test:web`
   ولا تعمل في CI إطلاقاً — باب مفتوح بلا حارس. الخطوة الجديدة:

   ```yaml
         - name: Test: web units (node --test)
           run: npm run test:web
   ```

2. **بوابة ثغرات التبعيات (fail-closed)** — `High`/`Critical` تُفشل الوظيفة:

   ```yaml
         - name: Audit npm dependencies (high and critical)
           run: |
             npm audit --audit-level=high
             npm audit --prefix server --audit-level=high
   ```

3. **خطوط Node الثلاثة** — `node: [22, 24, 26]` مطابقة لـ `engines`
   (`^22.22.2 || ^24.15.0 || >=26`).

## 2) `.github/workflows/demo-e2e.yml` — استبدل الملف كاملاً بالمحتوى التالي

```yaml
name: demo-e2e
# E2E صفحة التجربة العامة (أسبوع 2 من خارطة المنتَجة) — معلم آلي مستقل عن ci.yml:
# خادم حقيقي بقاعدة مؤقتة + Chromium حقيقي + رحلة زائر كاملة حتى رسالة مشفرة.
on:
  push:
    branches: ["main"]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  visitor-journey:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: "24"

      # اعتماديات الخادم الحقيقي (express/socket.io/...) — الـE2E يشغّله فعلاً
      - name: Install server deps
        run: |
          if [ -f server/package-lock.json ]; then npm ci --prefix server --no-audit --no-fund; else npm install --prefix server --no-audit --no-fund; fi

      # حزمة E2E معزولة عن الجذر عمداً — لا تمس حزمة اختبارات vitest إطلاقاً
      - name: Install e2e deps
        working-directory: e2e
        run: |
          if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
          npx playwright install --with-deps chromium

      - name: Run visitor journey (Playwright)
        working-directory: e2e
        run: npx playwright test -c playwright.config.js

      - name: Upload failure report
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: playwright-report
          path: e2e/test-results/
          retention-days: 7
```

الفرق الوحيد: `actions/checkout@v4` → `@v7` و`actions/setup-node@v4` → `@v7`
(توحيد مع `ci.yml` و`aab.yml`).

## بديل عن النسخ اليدوي

امنح تطبيق GitHub صلاحية **Workflows: write** (Repository settings → Installed
apps → your GitHub App → Permissions → Workflows → Read and write) ثم اطلب من
المساعد تطبيق التعديلين — سيُرفعان في دقيقة واحدة.
