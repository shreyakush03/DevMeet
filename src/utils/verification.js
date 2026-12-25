const crypto = require("crypto")
const { NOT_SUSPENDED_FILTER } = require("./visibility")

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000
const RESEND_COOLDOWN_MS = 60 * 1000

// verification is on hold unless switched on. Read at call time
const isVerificationRequired = () => process.env.REQUIRE_EMAIL_VERIFICATION === "true"

// only the hash is stored, so a database leak doesn't expose usable links
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex")

// rejects arrays and objects, so that query operators can't be injected
const isToken = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)

const createToken = () => crypto.randomBytes(32).toString("hex")

// a new token, and the fields to store for it
const createVerification = () => {
    const token = createToken()
    const now = Date.now()

    return {
        token,
        fields: {
            verifyTokenHash: hashToken(token),
            verifyTokenExpires: new Date(now + TOKEN_TTL_MS),
            verifyEmailSentAt: new Date(now)
        }
    }
}

// unverified accounts whose link can no longer be used. Legacy users have no emailVerified.
// A suspended one stays, so that signing up again can't replace it
const getExpiredSignupFilter = () => ({
    emailVerified: false,
    verifyTokenExpires: { $lte: new Date() },
    ...NOT_SUSPENDED_FILTER
})

module.exports = {
    isVerificationRequired,
    RESEND_COOLDOWN_MS,
    hashToken,
    isToken,
    createToken,
    createVerification,
    getExpiredSignupFilter
}
