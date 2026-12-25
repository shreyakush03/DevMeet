const express = require("express")
const verifyRouter = express.Router()
const User = require("../models/user")
const { resendLimiter } = require("../middlewares/rateLimit")
const { sendVerificationEmail } = require("../utils/email")
const { sendConfirmPage, sendSuccessPage, sendInvalidPage, sendErrorPage } = require("../utils/verifyPages")
const { isVerificationRequired, RESEND_COOLDOWN_MS, hashToken, isToken, createVerification } = require("../utils/verification")
const { NOT_SUSPENDED_FILTER } = require("../utils/visibility")

const RESEND_MESSAGE = "If this account needs verification, a new link has been sent"

// the account that a still usable token belongs to
const getTokenFilter = (token) => ({
    verifyTokenHash: hashToken(token),
    verifyTokenExpires: { $gt: new Date() },
    emailVerified: false
})

// only shows a button: mail scanners open links, so a GET must not verify
verifyRouter.get("/verify-email", async (req, res) => {
    try {
        const { token } = req.query
        if (!isToken(token) || !(await User.exists(getTokenFilter(token)))) {
            return sendInvalidPage(res)
        }
        sendConfirmPage(res, token)
    } catch (err) {
        console.error("Email verification failed: " + err.message)
        sendErrorPage(res)
    }
})

verifyRouter.post("/verify-email", async (req, res) => {
    try {
        const { token } = req.query
        if (!isToken(token)) {
            return sendInvalidPage(res)
        }
        // one atomic update, so that a token works only once
        const user = await User.findOneAndUpdate(getTokenFilter(token), {
            $set: { emailVerified: true },
            $unset: { verifyTokenHash: 1, verifyTokenExpires: 1, verifyEmailSentAt: 1 }
        })
        if (!user) {
            return sendInvalidPage(res)
        }
        sendSuccessPage(res)
    } catch (err) {
        console.error("Email verification failed: " + err.message)
        sendErrorPage(res)
    }
})

// answers the same for every account, so it doesn't reveal who has registered
verifyRouter.post("/verify-email/resend", resendLimiter, async (req, res) => {
    try {
        const { emailId } = req.body || {}
        if (typeof emailId !== "string") {
            return res.status(400).json({ message: "emailId is required" })
        }

        // on hold: same answer, but no new link
        if (!isVerificationRequired()) {
            return res.json({ message: RESEND_MESSAGE })
        }

        const { token, fields } = createVerification()
        // claimed in one step, so that concurrent requests send only one email
        const user = await User.findOneAndUpdate(
            {
                emailId: emailId.trim().toLowerCase(),
                emailVerified: false,
                ...NOT_SUSPENDED_FILTER,
                $or: [
                    { verifyEmailSentAt: null },
                    { verifyEmailSentAt: { $lt: new Date(Date.now() - RESEND_COOLDOWN_MS) } }
                ]
            },
            { $set: fields },
            { returnDocument: "after" }
        )
        if (user) {
            // not awaited: the response time must not depend on the mail
            sendVerificationEmail(user, token)
        }
        res.json({ message: RESEND_MESSAGE })
    } catch (err) {
        console.error("Resending the verification email failed: " + err.message)
        res.status(500).json({ message: "Please try again later" })
    }
})

module.exports = verifyRouter
