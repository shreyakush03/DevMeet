const validator = require("validator")

// bcrypt ignores everything after this
const MAX_PASSWORD_BYTES = 72

const WEAK_PASSWORD = { message: "Enter a strong password of at most 72 bytes", code: "WEAK_PASSWORD" }

const isAcceptablePassword = (value) => typeof value === "string" &&
    validator.isStrongPassword(value) && Buffer.byteLength(value) <= MAX_PASSWORD_BYTES

// unset wherever a reset link must stop working
const RESET_FIELDS = { resetTokenHash: 1, resetTokenExpires: 1, resetEmailSentAt: 1 }

module.exports = { WEAK_PASSWORD, isAcceptablePassword, RESET_FIELDS }
