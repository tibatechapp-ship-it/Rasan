/**
 * Account deletion endpoint shared by the Flutter client and public web form.
 * Password re-authentication is required; no bearer token alone can delete an account.
 */
const express = require("express");
const bcrypt = require("bcryptjs");
const path = require("path");
const fs = require("fs");
const { db, UPLOAD_DIR } = require("./db");

function createRouter({ authRequired, io } = {}) {
  if (typeof authRequired !== "function") throw new Error("account deletion requires authRequired");
  const router = express.Router();

  router.post("/account/wipe", authRequired, async (req, res) => {
    const { password } = req.body || {};
    if (typeof password !== "string" || !password.length || password.length > 72) {
      return res.status(400).json({ error: "password required" });
    }

    const row = db.prepare("SELECT id, password_hash, is_demo FROM users WHERE id = ?").get(req.user.id);
    if (!row) return res.status(401).json({ error: "unauthorized" });
    if (row.is_demo) return res.status(403).json({ error: "demo accounts cannot be deleted here" });

    const ok = await bcrypt.compare(password, row.password_hash);
    if (!ok) return res.status(401).json({ error: "wrong password" });

    const uid = req.user.id;
    const attachmentPaths = [];
    const wiped = {};

    // Keep filesystem side effects outside the SQL transaction. A rollback
    // must never leave a database row pointing at a file we already removed.
    try {
      db.exec("BEGIN");

      const attachments = db.prepare(
        "SELECT id FROM attachments WHERE uploader_id = ?"
      ).all(uid);
      for (const attachment of attachments) {
        attachmentPaths.push(path.join(UPLOAD_DIR, attachment.id + ".bin"));
      }

      wiped.attachments = db.prepare(
        "DELETE FROM attachments WHERE uploader_id = ?"
      ).run(uid).changes;

      // Messages are encrypted at rest. Deleting the sender's rows removes
      // their ciphertext and metadata; messages authored by other members stay.
      wiped.messages = db.prepare(
        "DELETE FROM messages WHERE sender_id = ?"
      ).run(uid).changes;

      wiped.stories = db.prepare("DELETE FROM stories WHERE user_id = ?").run(uid).changes;
      wiped.key_backups = db.prepare("DELETE FROM key_backups WHERE user_id = ?").run(uid).changes;
      wiped.device_tokens = db.prepare("DELETE FROM device_tokens WHERE user_id = ?").run(uid).changes;

      // This table is created by notifications.js in deployments where push
      // preferences are enabled. Absence must not abort account deletion.
      try {
        wiped.notification_preferences = db.prepare(
          "DELETE FROM notification_prefs WHERE user_id = ?"
        ).run(uid).changes;
      } catch (error) {
        if (!String(error.message).includes("no such table")) throw error;
        wiped.notification_preferences = 0;
      }

      wiped.group_keys = db.prepare("DELETE FROM group_keys WHERE user_id = ?").run(uid).changes;
      wiped.memberships = db.prepare(
        "DELETE FROM conversation_members WHERE user_id = ?"
      ).run(uid).changes;

      // ON DELETE SET NULL columns in this schema are NOT NULL in places;
      // dependent records above are therefore removed explicitly first.
      wiped.user = db.prepare("DELETE FROM users WHERE id = ?").run(uid).changes;
      wiped.empty_conversations = db.prepare(
        "DELETE FROM conversations WHERE id NOT IN " +
        "(SELECT DISTINCT conversation_id FROM conversation_members)"
      ).run().changes;

      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      console.error("[account-wipe] transaction failed:", error.message);
      return res.status(500).json({ error: "account deletion failed; no database changes were committed" });
    }

    // SQL is committed. Remove uploaded bytes afterwards; report cleanup
    // failures instead of pretending those files were erased successfully.
    let fileCleanupFailures = 0;
    for (const filePath of attachmentPaths) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (error) {
        fileCleanupFailures++;
        console.error("[account-wipe] attachment cleanup failed:", error.message);
      }
    }

    if (io && typeof io.sockets?.sockets?.forEach === "function") {
      io.sockets.sockets.forEach((socket) => {
        if (socket.user && socket.user.id === uid) {
          try { socket.disconnect(true); } catch {}
        }
      });
    }

    res.json({
      ok: true,
      wiped,
      file_cleanup_failures: fileCleanupFailures,
    });
  });

  return router;
}

module.exports = { createRouter };
