const RESEND_URL = "https://api.resend.com/emails"
const DEFAULT_FROM = "DevMeet <onboarding@resend.dev>"

const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => HTML_ENTITIES[char])

// error messages can echo what was sent, so strip tokens, credentials and addresses before logging
const redact = (message) => String(message)
    .replace(/[0-9a-f]{64}/gi, "[token]")
    .replace(/Bearer\s+[^\s"']+|re_\w+/g, "[key]")
    .replace(/[^\s<>()"']+@[^\s<>()"']+/g, "[email]")

// from the environment only: request headers can be forged to point the link elsewhere
const getVerificationLink = (token) => {
    const base = process.env.APP_URL || `http://localhost:${process.env.PORT || 7777}`
    return `${base.replace(/\/+$/, "")}/verify-email?token=${token}`
}

const buildVerificationEmail = (firstName, link) => {
    const greeting = `Hi ${firstName},`
    const body = "Welcome to DevMeet. Please verify your email address to activate your account."
    const expiry = "The link expires in 24 hours."
    const notYou = "If you did not sign up, do not click the link; ignore this message."

    return {
        subject: "Verify your email for DevMeet",
        html: `<p>${escapeHtml(greeting)}</p><p>${body}</p><p><a href="${escapeHtml(link)}">Verify my email</a></p><p>${expiry}</p><p>${notYou}</p>`,
        text: [greeting, body, `Verify my email: ${link}`, expiry, notYou].join("\n\n")
    }
}

// errors are logged, never thrown. label names the mail in the log
const sendMail = async (label, apiKey, emailId, content) => {
    try {
        const res = await fetch(RESEND_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                from: process.env.EMAIL_FROM || DEFAULT_FROM,
                to: [emailId],
                ...content
            }),
            signal: AbortSignal.timeout(10000)
        })

        if (!res.ok) {
            const { message } = await res.json().catch(() => ({}))
            console.error(`${label} failed with status ${res.status}: ${redact(message || "no message")}`)
        }
    } catch (err) {
        console.error(`${label} failed: ` + redact(err.message))
    }
}

// never rejects, so callers can fire and forget
const sendVerificationEmail = async ({ firstName, emailId }, token) => {
    try {
        const link = getVerificationLink(token)
        const apiKey = process.env.RESEND_API_KEY
        if (!apiKey) {
            console.warn("RESEND_API_KEY is not set, verification email skipped")
            // for local development only: whoever reads the log could verify the account
            if (process.env.NODE_ENV !== "production") {
                console.log("Verification link: " + link)
            }
            return
        }
        await sendMail("Verification email", apiKey, emailId, buildVerificationEmail(firstName, link))
    } catch (err) {
        console.error("Verification email failed: " + redact(err.message))
    }
}

// a fragment, so that the token never reaches server logs. From the environment only, like above
const getResetLink = (token) => {
    const base = process.env.FRONTEND_URL || "http://localhost:5173"
    return `${base.replace(/\/+$/, "")}/reset-password#token=${token}`
}

const buildPasswordResetEmail = (firstName, link) => {
    const greeting = `Hi ${firstName},`
    const body = "Someone asked to reset the DevMeet password for this account."
    const expiry = "The link expires in 1 hour and works once."
    const notYou = "If it wasn't you, ignore this email. Your password stays the same."

    return {
        subject: "Reset your DevMeet password",
        html: `<p>${escapeHtml(greeting)}</p><p>${body}</p><p><a href="${escapeHtml(link)}">Choose a new password</a></p><p>${expiry}</p><p>${escapeHtml(notYou)}</p>`,
        text: [greeting, body, `Choose a new password: ${link}`, expiry, notYou].join("\n\n")
    }
}

// never rejects. In production the link and token are never printed
const sendPasswordResetEmail = async ({ firstName, emailId }, token) => {
    try {
        const link = getResetLink(token)
        const isProduction = process.env.NODE_ENV === "production"
        if (!isProduction) {
            console.log("Password reset link: " + link)
        }
        // reserved, so no mailbox exists. The dummy users have such addresses
        if (emailId.toLowerCase().endsWith(".test")) {
            return
        }
        const apiKey = process.env.RESEND_API_KEY
        if (!apiKey) {
            const report = isProduction ? console.error : console.warn
            report("RESEND_API_KEY is not set, password reset email skipped")
            return
        }
        await sendMail("Password reset email", apiKey, emailId, buildPasswordResetEmail(firstName, link))
    } catch (err) {
        console.error("Password reset email failed: " + redact(err.message))
    }
}

module.exports = { sendVerificationEmail, sendPasswordResetEmail, escapeHtml }
