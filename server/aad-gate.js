function enforceMinAadVersion(aadVersion, reject, env = process.env) {
  const MIN = Number(env.MIN_AAD_VERSION) || 1;
  if (aadVersion < MIN) {
    reject({ reason: "aad_version_deprecated", aadVersion, min: MIN });
    return false;
  }
  return true;
}
module.exports = { enforceMinAadVersion };
