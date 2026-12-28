const { test, before, after, beforeEach, afterEach } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const request = require("supertest")

process.env.JWT_SECRET = "test-secret"
const app = require("../src/app")
const { applyHostingDefaults, withFrontend } = require("../src/config/hosting")
const { getCookieOptions } = require("../src/utils/cookie")

const NAMES = ["FRONTEND_DIR", "FRONTEND_URL", "APP_URL", "RENDER_EXTERNAL_URL", "NODE_ENV"]
let dir, site, saved

before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "devmeet-site-"))
    fs.mkdirSync(path.join(dir, "assets"))
    fs.writeFileSync(path.join(dir, "index.html"), "<title>DevMeet</title>")
    fs.writeFileSync(path.join(dir, "assets", "app-1.js"), "1")
    site = withFrontend(app, dir)
})
after(() => fs.rmSync(dir, { recursive: true, force: true }))
beforeEach(() => {
    saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]))
    NAMES.forEach((name) => delete process.env[name])
})
afterEach(() => {
    for (const name of NAMES) {
        if (saved[name] === undefined) {
            delete process.env[name]
        } else {
            process.env[name] = saved[name]
        }
    }
})

test("pages get the app, also where the API has a route of the same name", async () => {
    for (const page of ["/", "/profile/view", "/feed", "/sprints/65f0c0c0c0c0c0c0c0c0c0c0"]) {
        const res = await request(site).get(page)
        assert.equal(res.status, 200, page)
        assert.match(res.text, /<title>DevMeet/)
        assert.equal(res.headers["cache-control"], "no-cache")
        assert.equal(res.headers["x-frame-options"], "DENY")
    }
})

test("the API is under /api, and unknown addresses there don't get the page", async () => {
    assert.equal((await request(site).get("/api/feed")).status, 401)
    const missing = await request(site).get("/api/nothing-here")
    assert.equal(missing.status, 404)
    assert.deepEqual(missing.body, { message: "Not found" })
})

test("built files are cached, and a missing one is not answered with the page", async () => {
    const file = await request(site).get("/assets/app-1.js")
    assert.equal(file.status, 200)
    assert.match(file.headers["cache-control"], /immutable/)
    assert.equal((await request(site).get("/assets/old.js")).status, 404)
})

test("files outside the folder can't be read", async () => {
    for (const address of ["/..%2fpackage.json", "/assets/..%2f..%2fpackage.json", "/.env"]) {
        assert.doesNotMatch((await request(site).get(address)).text, /dependencies|JWT_SECRET/)
    }
})

test("the addresses default to the host's, and explicit ones win", () => {
    process.env.RENDER_EXTERNAL_URL = "https://devmeet.example"
    applyHostingDefaults()
    assert.equal(process.env.FRONTEND_URL, undefined)

    process.env.FRONTEND_DIR = dir
    applyHostingDefaults()
    assert.equal(process.env.FRONTEND_URL, "https://devmeet.example")
    assert.equal(process.env.APP_URL, "https://devmeet.example/api")

    process.env.FRONTEND_URL = "https://own.example"
    delete process.env.APP_URL
    applyHostingDefaults()
    assert.equal(process.env.APP_URL, "https://own.example/api")
})

test("the login cookie is only sent across sites when the frontend is on another one", () => {
    process.env.NODE_ENV = "production"
    assert.equal(getCookieOptions().sameSite, "none")
    process.env.FRONTEND_DIR = dir
    assert.equal(getCookieOptions().sameSite, "lax")
    assert.equal(getCookieOptions().secure, true)
})
