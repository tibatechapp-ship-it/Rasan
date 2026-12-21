# Stage 0 Baseline Report — historical snapshot

> This file records the initial baseline only. Its statements about signing, endpoint defaults, and account deletion have been superseded by the current work on `release/google-play-compliance`. Use [verified-data-inventory.md](./verified-data-inventory.md) for the current evidence inventory and release prerequisites.

- Initial branch: `release/google-play-compliance`
- Initial base commit inspected: `f45946c` (`feat/multiplatform-mesh-vpn`)
- Android `applicationId` / `namespace`: `com.rasan.rasan_mobile`
- Android `minSdk`: `maxOf(23, flutter.minSdkVersion)`
- Initial baseline used Flutter SDK defaults for `compileSdk` / `targetSdk`; current branch pins both to API 36.
- Initial baseline allowed debug signing for Release; current branch removes that fallback and adds a mandatory signing validation task.
- Initial baseline allowed a debug cleartext manifest flag; current branch keeps that flag in the debug manifest only. Production transport still requires deployed endpoint verification.
- Initial baseline identified camera, microphone, notification, network, Wi-Fi and Bluetooth permissions. Review the merged manifest and runtime permission UX before release.
- The server already had an authenticated account wipe route; current branch adds the Flutter settings flow, a public web deletion resource, safer post-commit file cleanup, and client reporting for cleanup failures.
- Store listing assets: `mobile/docs/store/listing-ar.md`, `mobile/docs/store/listing-en.md`.
