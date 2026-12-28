const path = require("path")
const express = require("express")

// One address for the website and the API, so that the login cookie is first-party: browsers
// may refuse it when the two are on different sites. Used when FRONTEND_DIR is set

const getFrontendDir = () => process.env.FRONTEND_DIR ? path.resolve(process.env.FRONTEND_DIR) : null

// the public address is the same for both, and Render tells what it is
const applyHostingDefaults = () => {
    if (!getFrontendDir()) {
        return
    }
    process.env.FRONTEND_URL ||= process.env.RENDER_EXTERNAL_URL || ""
    if (process.env.FRONTEND_URL) {
        process.env.APP_URL ||= process.env.FRONTEND_URL + "/api"
    }
}

const withFrontend = (api, dir) => {
    const site = express()
    site.disable("x-powered-by")
    site.use((req, res, next) => {
        res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "strict-origin-when-cross-origin" })
        next()
    })
    site.use("/api", api, (req, res) => res.status(404).json({ message: "Not found" }))
    // built file names contain a hash of the content, so they never change
    site.use("/assets", express.static(path.join(dir, "assets"), { immutable: true, maxAge: "1y", fallthrough: false }))
    site.use(express.static(dir, { index: false }))
    // the pages are routes inside the app. Never cached, so that a new version shows up
    site.get("/{*page}", (req, res) => {
        res.set("Cache-Control", "no-cache")
        res.sendFile("index.html", { root: dir })
    })
    return site
}

module.exports = { getFrontendDir, applyHostingDefaults, withFrontend }
