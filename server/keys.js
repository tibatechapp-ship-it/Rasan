const crypto = require("crypto");

function validateP256PublicKey(b64) {
  if (typeof b64 !== "string" || b64.length < 80) return false;
  let buf;
  try { buf = Buffer.from(b64, "base64"); } catch { return false; }
  if (buf.length !== 65) return false;
  if (buf[0] !== 0x04) return false;
  try {
    crypto.createPublicKey({
      key: {
        kty: "EC", crv: "P-256",
        x: buf.subarray(1, 33).toString("base64url"),
        y: buf.subarray(33, 65).toString("base64url")
      },
      format: "jwk"
    });
    return true;
  } catch { return false; }
}

module.exports = { validateP256PublicKey };
