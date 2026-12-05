# Rasan — verified Google Play data inventory and release inputs

Status: engineering inventory for review, not a completed Google Play Data safety declaration or final privacy policy.

Reviewed branch: `release/google-play-compliance`

## Data visible in the current repository implementation

| Data category | Evidence in implementation | Handling / deletion notes |
|---|---|---|
| Account identity | `users.username`, optional `users.email`, `locale`, `created_at` | Account row is deleted by `POST /api/account/wipe`. |
| Authentication | `users.password_hash`; JWT session records | Password is stored as a bcrypt hash. Sessions are removed by the account foreign-key cascade. |
| Public identity key | `users.public_key` | Stored by the server; account row deletion removes it. |
| Message content | `messages.ciphertext`, `iv`, type, sender, conversation, time, key version, attachment reference | Server stores ciphertext and metadata. Do not describe metadata as end-to-end encrypted. Messages authored by the deleted account are deleted; messages from other participants remain. |
| Conversation metadata | Conversation type/name/description/owner and membership, role, join/read state | Membership is deleted. Conversations with no remaining members are deleted; shared conversations remain. |
| Attachments | `attachments` rows and files under `DATA_DIR/uploads` | Account deletion removes attachment rows and attempts file deletion after the SQL transaction commits. The response reports file cleanup failures. |
| Stories | Encrypted story payload, IV, type, timestamps/expiry; story views | Stories owned by the account and dependent views are removed through explicit delete / foreign-key cascades. |
| Group and MLS key material | `group_keys`, `mls_epochs`, `mls_wraps` | User-linked key rows are removed through foreign-key cascades. |
| Key backup | Encrypted backup, IV, salt, KDF iteration count, timestamp | Explicitly deleted with account. |
| Push notifications | FCM token, platform, created/updated timestamps; notification preferences | Device-token rows and preferences are deleted with the account. Firebase Cloud Messaging is present in the Flutter client and Firebase Admin is present in the server. |
| Device sessions | Session ID, coarse device label, created/last-seen/revoked timestamps | Sessions are removed with the account. |
| User interactions | Blocks, bans, reactions, poll votes and story views | User-linked records are removed through foreign-key cascades. |

## Platform permissions and SDKs found

- Android manifest declares Internet/network and Wi-Fi state permissions, camera, microphone, audio settings, Bluetooth/Bluetooth Connect, wake lock, and notification permission.
- Flutter dependencies include Firebase Core, Firebase Messaging, local notifications, WebRTC, image picker, secure storage, shared preferences, HTTP, Socket.IO, and cryptography.
- Camera and microphone are used by WebRTC through `getUserMedia`.
- Firebase Messaging obtains and registers an FCM token with the server.
- This inventory does not by itself determine every data disclosure required by Google Play. Each SDK's current behavior, Firebase project configuration, server hosting/logging, backups, monitoring and operational access must also be checked.

## Known release controls now enforced in this branch

- Release signing no longer falls back to the Android debug certificate.
- The AAB workflow fails when upload-keystore secrets are missing.
- Release builds require `RASAN_API_BASE` as a repository variable and validate that it is an absolute HTTPS URL without embedded credentials.
- The Flutter app validates the production API endpoint at startup in release mode.
- Static TURN credentials are not injected into the mobile binary. TURN relay authentication still requires a short-lived credential design before it can be declared production-ready. STUN-only operation does not guarantee connectivity through every NAT/firewall.

## Required GitHub Actions configuration

Repository variable:
- `RASAN_API_BASE`: public production API origin, for example the operator's actual HTTPS service origin. Do not use localhost, emulator addresses, or a placeholder.

Repository secrets:
- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

Never paste keystore bytes or passwords into issues, pull requests, source files, or chat. Configure them directly in the repository's protected Actions secrets.

## Account deletion resource

The public page is served at `/delete-account.html` by the existing static web host. Before submitting it to Play Console:
1. Deploy the reviewed commit to the actual HTTPS production host.
2. Open the page in a private browser session without the app installed.
3. Verify a valid account can authenticate and delete itself.
4. Verify a wrong password does not delete anything.
5. Verify the account can no longer log in and that the page accurately reports attachment cleanup failures.
6. Record the final public HTTPS URL in Play Console.

## Items deliberately not asserted yet

The repository does not establish a verified retention period for production logs, backups, hosting snapshots, support records or Firebase-side records. No fixed deletion SLA is asserted here. The production operator must document and verify these systems before publishing a final privacy policy or completing the Data safety form.

Also not proven by repository inspection alone:
- the legal identity and contact address of the data controller;
- the exact production hosting region and subprocessors;
- whether production backups or infrastructure logs retain deleted identifiers/content and for how long;
- whether every release network request is HTTPS/WSS in the deployed environment;
- WebRTC relay coverage and the security properties of the deployed signaling path;
- the final merged Android manifest and actual runtime permission/disclosure UX on supported Android versions.

Do not copy this inventory verbatim into the Play Console as a completed declaration. Reconcile it with production configuration and every third-party SDK first.
