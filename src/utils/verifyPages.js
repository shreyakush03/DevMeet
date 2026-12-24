const crypto = require("crypto")
const { escapeHtml } = require("./email")

const STYLE = "body{font-family:sans-serif;max-width:30rem;margin:4rem auto;padding:0 1rem;text-align:center}button{font-size:1rem;padding:.6rem 1.2rem;cursor:pointer}"

// allows exactly the style block above, and nothing else
const STYLE_HASH = crypto.createHash("sha256").update(STYLE).digest("base64")

const HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; frame-ancestors 'none'; form-action 'self'`
}

const sendPage = (res, status, title, content) => {
    res.status(status).set(HEADERS).type("html").send(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>` +
        `<body><h1>${escapeHtml(title)}</h1>${content}</body></html>`
    )
}

// the action has only a query, so it also works when APP_URL has a path prefix
const sendConfirmPage = (res, token) => sendPage(res, 200, "Verify your email",
    `<form method="post" action="?token=${escapeHtml(encodeURIComponent(token))}">` +
    `<button type="submit">Verify my email</button></form>`)

const sendSuccessPage = (res) => {
    const url = process.env.FRONTEND_URL
    const link = url ? `<p><a href="${escapeHtml(url)}">Open DevMeet</a></p>` : ""
    sendPage(res, 200, "Email verified", `<p>Your email is verified. You can now log in.</p>${link}`)
}

const sendInvalidPage = (res) => sendPage(res, 400, "Link not valid",
    "<p>This verification link is invalid or expired. Please request a new one.</p>")

const sendErrorPage = (res) => sendPage(res, 500, "Something went wrong",
    "<p>Please try again later.</p>")

module.exports = { sendConfirmPage, sendSuccessPage, sendInvalidPage, sendErrorPage }
