const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser, verifyUser } = require("./helpers");
const User = require("../src/models/user");
const { resendStore } = require("../src/middlewares/rateLimit");

useDatabase();

const EMAIL = "al@example.com";
const CREATED = { message: "Account created. Please check your email to verify your account", verificationRequired: true };
const RESENT = { message: "If this account needs verification, a new link has been sent" };
const DUPLICATE = "ERROR : An account with this emailId already exists";
let fetchMock, log;

test.beforeEach(async (t) => {
    await resendStore.resetAll();
    process.env.RESEND_API_KEY = "re_test";
    fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
    log = t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", () => {});
});

test.afterEach(() => {
    process.env.NODE_ENV = "test";
    process.env.RESEND_API_KEY = "";
    process.env.APP_URL = "";
    process.env.REQUIRE_EMAIL_VERIFICATION = "true";
});

const signup = (emailId = EMAIL) => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId, password: PASSWORD, age: 25 });
const login = (emailId = EMAIL, password = PASSWORD) => request(app).post("/login").send({ emailId, password });
const resend = (emailId = EMAIL) => request(app).post("/verify-email/resend").send({ emailId });

const mailText = (call) => JSON.parse(fetchMock.mock.calls[call].arguments[1].body).text;
// the path and query of the link in a mocked mail
const mailedLink = (call = fetchMock.mock.callCount() - 1) => {
    const url = new URL(mailText(call).match(/http\S+/)[0]);
    return url.pathname + url.search;
};
const tokenOf = (link) => link.split("token=")[1];
const stored = (emailId = EMAIL) => User.findOne({ emailId }).lean();
const ago = (ms) => new Date(Date.now() - ms);
const update = (fields, emailId = EMAIL) => User.updateOne({ emailId }, fields);
const expire = (emailId) => update({ verifyTokenExpires: ago(1000) }, emailId);
const endCooldown = () => update({ verifyEmailSentAt: ago(61000) });

const assertPage = (res) => {
    assert.match(res.headers["content-type"], /^text\/html/);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    const csp = res.headers["content-security-policy"];
    for (const directive of ["default-src 'none'", "frame-ancestors 'none'", "form-action 'self'"]) {
        assert.ok(csp.includes(directive), directive);
    }
    const style = res.text.match(/<style>(.*?)<\/style>/)[1];
    const hash = crypto.createHash("sha256").update(style).digest("base64");
    assert.ok(csp.includes(`style-src 'sha256-${hash}'`));
};
const assertInvalid = async (req) => {
    const res = await req.expect(400);
    assert.match(res.text, /invalid or expired.*request a new one/i);
    assertPage(res);
};

test("signup, verify through the mailed link, then log in", async () => {
    const res = await signup().expect(200);
    assert.deepEqual(res.body, CREATED);
    assert.equal(fetchMock.mock.callCount(), 1);
    const link = mailedLink();
    const token = tokenOf(link);
    assert.match(token, /^[0-9a-f]{64}$/);

    const user = await stored();
    assert.equal(user.emailVerified, false);
    assert.equal(user.verifyTokenHash, crypto.createHash("sha256").update(token).digest("hex"));
    assert.equal(JSON.stringify(user).includes(token), false);
    const lifetime = user.verifyTokenExpires - user.verifyEmailSentAt;
    assert.equal(lifetime, 24 * 60 * 60 * 1000);

    const blocked = await login().expect(403);
    assert.deepEqual(blocked.body, { message: "Please verify your email first", code: "EMAIL_NOT_VERIFIED" });
    assert.equal(blocked.headers["set-cookie"], undefined);
    const wrong = await login(EMAIL, "Wr0ng!Pass1").expect(404);
    assert.equal(wrong.text, "Error : Invalid credentials");

    // opening the link, as a mail scanner would, changes nothing
    for (let i = 0; i < 2; i++) {
        const page = await request(app).get(link).expect(200);
        assertPage(page);
        assert.ok(page.text.includes(`<form method="post" action="?token=${token}">`));
        assert.ok(page.text.includes("Verify my email</button>"));
    }
    assert.equal((await stored()).emailVerified, false);
    await login().expect(403);

    const done = await request(app).post(link).type("form").expect(200);
    assertPage(done);
    assert.ok(done.text.includes('href="http://localhost:5173"'));
    const verified = await stored();
    assert.equal(verified.emailVerified, true);
    for (const field of ["verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt"]) {
        assert.equal(field in verified, false);
    }
    const session = await login().expect(200);
    assert.ok(session.headers["set-cookie"]);
    assert.equal(session.body.emailVerified, true);

    // single use
    await assertInvalid(request(app).post(link));
    await assertInvalid(request(app).get(link));
});

test("concurrent use of a link verifies once", async () => {
    await signup().expect(200);
    const link = mailedLink();
    const results = await Promise.all([request(app).post(link), request(app).post(link)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
});

test("token fields are never in responses", async () => {
    await signup().expect(200);
    const user = await User.findOne();
    const json = user.toJSON();
    for (const field of ["verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt", "password"]) {
        assert.equal(field in json, false);
    }
    assert.equal(json.emailVerified, false);

    // even if the fields are still stored on an account that can log in
    await update({ emailVerified: true });
    const res = await login().expect(200);
    const view = await request(app).get("/profile/view").set("Cookie", res.headers["set-cookie"]).expect(200);
    for (const body of [res.body, view.body]) {
        assert.equal(JSON.stringify(body).includes("verify"), false);
        assert.equal(JSON.stringify(body).includes(tokenOf(mailedLink())), false);
    }
});

test("there is a partial index on the token hash", async () => {
    const index = (await User.collection.indexes()).find((i) => i.name === "verifyTokenHash_1");
    assert.deepEqual(index.partialFilterExpression, { verifyTokenHash: { $type: "string" } });
});

test("expired, unknown, malformed and array tokens are rejected", async () => {
    await signup().expect(200);
    const token = tokenOf(mailedLink());
    const queries = [
        "", "?token=", "?token=abc", "?token=" + "z".repeat(64), "?token=" + token + "0",
        "?token=" + "0".repeat(64), `?token=${token}&token=${token}`, `?token[]=${token}`, "?token[$ne]=null"
    ];
    for (const query of queries) {
        await assertInvalid(request(app).get("/verify-email" + query));
        await assertInvalid(request(app).post("/verify-email" + query));
    }
    assert.equal((await stored()).emailVerified, false);

    await expire();
    await assertInvalid(request(app).get("/verify-email?token=" + token));
    await assertInvalid(request(app).post("/verify-email?token=" + token));
    assert.equal((await stored()).emailVerified, false);
});

test("resend replaces the link, after a cooldown", async () => {
    await signup().expect(200);
    const first = mailedLink();

    assert.deepEqual((await resend().expect(200)).body, RESENT);
    assert.equal(fetchMock.mock.callCount(), 1);
    await request(app).get(first).expect(200);

    await endCooldown();
    assert.deepEqual((await resend("  AL@Example.com ").expect(200)).body, RESENT);
    assert.equal(fetchMock.mock.callCount(), 2);
    const second = mailedLink();
    assert.notEqual(second, first);
    await assertInvalid(request(app).post(first));
    await request(app).post(second).expect(200);
});

test("concurrent resends send one email", async () => {
    await signup().expect(200);
    await endCooldown();
    await Promise.all([resend(), resend(), resend()]);
    assert.equal(fetchMock.mock.callCount(), 2);
});

test("resend renews an expired link", async () => {
    await signup().expect(200);
    await expire();
    await endCooldown();
    await resend().expect(200);
    await request(app).post(mailedLink()).expect(200);
});

test("resend answers the same whatever the account state, without waiting for mail", { timeout: 5000 }, async () => {
    await signup().expect(200);
    await endCooldown();
    await signup("done@example.com").expect(200);
    await verifyUser("done@example.com");
    await User.collection.insertOne({ firstName: "Old", emailId: "old@example.com" });
    fetchMock.mock.resetCalls();
    fetchMock.mock.mockImplementation(() => new Promise(() => {}));

    for (const emailId of ["nobody@example.com", "done@example.com", "old@example.com", "", EMAIL]) {
        const res = await resend(emailId).expect(200);
        assert.deepEqual(res.body, RESENT);
    }
    assert.equal(fetchMock.mock.callCount(), 1);
});

test("resend requires a string", async () => {
    for (const body of [undefined, {}, { emailId: 5 }, { emailId: ["a@example.com"] }, { emailId: { $ne: null } }]) {
        await request(app).post("/verify-email/resend").send(body).expect(400);
    }
});

test("resend is limited to 10 requests an hour per IP", async () => {
    for (let i = 0; i < 10; i++) {
        await resend("nobody@example.com").expect(200);
    }
    const res = await resend("nobody@example.com").expect(429);
    assert.match(res.text, /Too many requests/);
    // its own store: signup is not affected
    await signup().expect(200);
});

test("an unverified account with an expired link is replaced on signup", async () => {
    await signup("j.doe@gmail.com").expect(200);
    const old = await stored("j.doe@gmail.com");
    const oldLink = mailedLink();
    await expire("j.doe@gmail.com");

    const res = await signup("jdoe+new@googlemail.com").expect(200);
    assert.deepEqual(res.body, CREATED);
    assert.equal(await User.countDocuments(), 1);
    const user = await stored("jdoe+new@googlemail.com");
    assert.notEqual(String(user._id), String(old._id));
    assert.equal(user.emailVerified, false);
    await assertInvalid(request(app).post(oldLink));
    await request(app).post(mailedLink()).expect(200);
});

test("unexpired, verified and legacy accounts are not replaced", async () => {
    const assertKept = async () => {
        const before = await User.find().lean();
        const res = await signup().expect(400);
        assert.equal(res.text, DUPLICATE);
        assert.deepEqual(await User.find().lean(), before);
    };

    await signup().expect(200);
    await assertKept();

    // verified, even with a stale expiry left behind
    await update({ emailVerified: true });
    await expire();
    await assertKept();

    await update({ $unset: { emailVerified: 1 } });
    await assertKept();

    // an expired signup next to a legacy account for the same address
    await update({ emailVerified: false });
    await User.collection.insertOne({ firstName: "Old", emailId: EMAIL });
    await assertKept();
});

test("an account renewed during a new signup is not deleted", async (t) => {
    await signup().expect(200);
    await expire();
    const hash = bcrypt.hash.bind(bcrypt);
    // runs between the duplicate check and the delete
    t.mock.method(bcrypt, "hash", async (...args) => {
        await update({ verifyTokenExpires: new Date(Date.now() + 60000) });
        return hash(...args);
    });
    const id = String((await stored())._id);
    const res = await signup().expect(400);
    assert.equal(res.text, DUPLICATE);
    assert.equal(String((await stored())._id), id);
});

const insertLegacy = async (emailId) => User.collection.insertOne({
    firstName: "Old", emailId, password: await bcrypt.hash(PASSWORD, 4), age: 25
});

test("legacy users log in and stay in the feed and can get requests", async () => {
    const me = await createUser("Me");
    const { insertedId } = await insertLegacy("old@example.com");

    await login("old@example.com").expect(200);
    assert.equal("emailVerified" in await stored("old@example.com"), false);
    const feed = await me.agent.get("/feed").expect(200);
    assert.deepEqual(feed.body.data.map((u) => u._id), [String(insertedId)]);
    await me.agent.post("/request/send/interested/" + insertedId).expect(200);
});

test("unverified users are hidden from the feed and requests", async () => {
    const me = await createUser("Me");
    await signup().expect(200);
    const { _id } = await stored();

    assert.deepEqual((await me.agent.get("/feed").expect(200)).body.data, []);
    for (const status of ["interested", "ignored"]) {
        const hidden = await me.agent.post(`/request/send/${status}/${_id}`).expect(404);
        const missing = await me.agent.post(`/request/send/${status}/${new mongoose.Types.ObjectId()}`).expect(404);
        assert.deepEqual(hidden.body, missing.body);
    }
    assert.equal(await mongoose.model("ConnectionRequest").countDocuments(), 0);

    await request(app).post(mailedLink()).expect(200);
    assert.equal((await me.agent.get("/feed").expect(200)).body.data.length, 1);
    await me.agent.post("/request/send/interested/" + _id).expect(200);
});

test("without an API key the link is logged, except in production", async () => {
    process.env.RESEND_API_KEY = "";
    const logged = () => log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");

    await signup().expect(200);
    const link = logged().match(/http:\/\/localhost:7777(\/verify-email\?token=[0-9a-f]{64})/)[1];
    await request(app).post(link).expect(200);

    log.mock.resetCalls();
    process.env.NODE_ENV = "production";
    await signup("bo@example.com").expect(200);
    assert.equal(log.mock.callCount(), 0);
    assert.equal(fetchMock.mock.callCount(), 0);
});

test("the link uses APP_URL, never the request headers", async () => {
    const spoofed = () => request(app).post("/signup")
        .set("Host", "evil.test").set("X-Forwarded-Host", "evil.test").set("Origin", "http://evil.test");
    const send = (emailId) => spoofed()
        .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId, password: PASSWORD, age: 25 }).expect(200);

    await send(EMAIL);
    assert.match(mailText(0), /http:\/\/localhost:7777\/verify-email\?token=/);
    process.env.APP_URL = "https://api.example.com/v1//";
    await send("bo@example.com");
    assert.match(mailText(1), /https:\/\/api\.example\.com\/v1\/verify-email\?token=/);
    assert.equal(JSON.stringify(fetchMock.mock.calls.map((c) => c.arguments[1].body)).includes("evil.test"), false);
});

// run from an empty directory, so that no .env file is read
const startServer = (t, env) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "devtinder-"));
    const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "app.js")], {
        cwd,
        env: {
            ...process.env,
            NODE_ENV: "production",
            JWT_SECRET: "test-secret",
            // the in-memory server and a free port, should the check let it through
            DB_CONNECTION_STRING: `mongodb://${mongoose.connection.host}:${mongoose.connection.port}/startup`,
            PORT: "0",
            ...env
        }
    });
    const exited = new Promise((resolve) => child.on("close", resolve));
    t.after(async () => {
        child.kill();
        await exited;
        fs.rmSync(cwd, { recursive: true, force: true });
    });
    let output = "";
    const listening = new Promise((resolve) => {
        for (const stream of [child.stdout, child.stderr]) {
            stream.on("data", (data) => {
                output += data;
                if (output.includes("listening")) {
                    resolve();
                }
            });
        }
    });
    return { exited, listening, output: () => output };
};

const PRODUCTION = { RESEND_API_KEY: "re_test", EMAIL_FROM: "a@example.com", APP_URL: "https://api.example.com" };

for (const name of Object.keys(PRODUCTION)) {
    test(`production does not start without ${name}`, { timeout: 60000 }, async (t) => {
        const server = startServer(t, { ...PRODUCTION, [name]: "" });
        assert.equal(await server.exited, 1);
        assert.ok(server.output().includes("Missing required environment variables in production: " + name));
        assert.doesNotMatch(server.output(), /Database|listening/);
    });
}

test("with verification off, production starts without the mail settings", { timeout: 60000 }, async (t) => {
    const server = startServer(t, { REQUIRE_EMAIL_VERIFICATION: "false", RESEND_API_KEY: "", EMAIL_FROM: "", APP_URL: "" });
    await Promise.race([server.listening, server.exited]);
    assert.match(server.output(), /listening/);
});

test("production starts when everything is set", { timeout: 60000 }, async (t) => {
    const server = startServer(t, PRODUCTION);
    await Promise.race([server.listening, server.exited]);
    assert.match(server.output(), /listening/);
});
