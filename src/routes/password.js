const express = require("express")
const passwordRouter = express.Router()
const bcrypt = require("bcrypt")
const User = require("../models/user")
const { forgotLimiter, resetLimiter } = require("../middlewares/rateLimit")
const { sendPasswordResetEmail } = require("../utils/email")
const { getCookieOptions } = require("../utils/cookie")
const { hashToken, isToken, createToken } = require("../utils/verification")
const { WEAK_PASSWORD, isAcceptablePassword, RESET_FIELDS } = require("../utils/password")
const { NOT_SUSPENDED_FILTER } = require("../utils/visibility")
const { endSessions } = require("../realtime")

const RESET_TTL_MS = 60 * 60 * 1000
const COOLDOWN_MS = 5 * 60 * 1000

const FORGOT_MESSAGE = "If an account exists for this email, we've sent a link to reset the password"
const INVALID_LINK = { message: "This link is invalid or has expired", code: "INVALID_LINK" }
const SERVER_ERROR = { message: "Please try again later", code: "SERVER_ERROR" }

// stores a new token on the account, unless one was mailed a moment ago.
// One atomic step, so that concurrent requests send only one email
const claimReset = async (userId) => {
    const token = createToken()
    const now = Date.now()
    const user = await User.findOneAndUpdate(
        {
            _id: userId,
            ...NOT_SUSPENDED_FILTER,
            $or: [
                { resetEmailSentAt: null },
                { resetEmailSentAt: { $lt: new Date(now - COOLDOWN_MS) } }
            ]
        },
        {
            $set: {
                resetTokenHash: hashToken(token),
                resetTokenExpires: new Date(now + RESET_TTL_MS),
                resetEmailSentAt: new Date(now)
            }
        },
        { returnDocument: "after" }
    )
    return user && { user, token }
}

// answers the same for every account, so it doesn't reveal who has registered
passwordRouter.post("/password/forgot", forgotLimiter, async (req, res) => {
    try {
        const { emailId } = req.body || {}
        if (typeof emailId !== "string") {
            return res.status(400).json({ message: "emailId is required" })
        }

        // sorted: old databases may hold two accounts with one address
        const account = await User.findOne({ emailId: emailId.trim().toLowerCase(), ...NOT_SUSPENDED_FILTER })
            .sort({ _id: 1 })
            .select("_id")
        const reset = account && await claimReset(account._id)
        if (reset) {
            // not awaited: the response time must not depend on the mail
            sendPasswordResetEmail(reset.user, reset.token)
        }
        res.json({ message: FORGOT_MESSAGE })
    } catch (err) {
        // the name only: errors can quote personal data
        console.error("Password reset request failed: " + err.name)
        res.status(500).json(SERVER_ERROR)
    }
})

// the account that a still usable token belongs to
const getTokenFilter = (token) => ({
    resetTokenHash: hashToken(token),
    resetTokenExpires: { $gt: new Date() },
    ...NOT_SUSPENDED_FILTER
})

passwordRouter.post("/password/reset", resetLimiter, async (req, res) => {
    try {
        const { token, newPassword } = req.body || {}
        // checked first, so that a weak password doesn't use up the link
        if (!isAcceptablePassword(newPassword)) {
            return res.status(400).json(WEAK_PASSWORD)
        }
        // the lookup spares the costly hash for links that don't work
        if (!isToken(token) || !(await User.exists(getTokenFilter(token)))) {
            return res.status(400).json(INVALID_LINK)
        }

        const password = await bcrypt.hash(newPassword, 10)
        // one atomic update, so that a token works only once.
        // Opening the mail proves the inbox, and every session ends
        const user = await User.findOneAndUpdate(getTokenFilter(token), {
            $set: { password, emailVerified: true },
            $inc: { sessionVersion: 1 },
            $unset: { ...RESET_FIELDS, verifyTokenHash: 1, verifyTokenExpires: 1, verifyEmailSentAt: 1 }
        })
        if (!user) {
            return res.status(400).json(INVALID_LINK)
        }
        endSessions(user._id)
        res.clearCookie("token", getCookieOptions())
        res.json({ message: "Password changed. Please log in" })
    } catch (err) {
        console.error("Password reset failed: " + err.name)
        res.status(500).json(SERVER_ERROR)
    }
})

module.exports = passwordRouter
