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

        const res = await fetch(RESEND_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                from: process.env.EMAIL_FROM || DEFAULT_FROM,
                to: [emailId],
                ...buildVerificationEmail(firstName, link)
            }),
            signal: AbortSignal.timeout(10000)
        })

        if (!res.ok) {
            const { message } = await res.json().catch(() => ({}))
            console.error(`Verification email failed with status ${res.status}: ${redact(message || "no message")}`)
        }
    } catch (err) {
        console.error("Verification email failed: " + redact(err.message))
    }
}

module.exports = { sendVerificationEmail, escapeHtml }
