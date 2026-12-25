const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser } = require("./helpers");
const User = require("../src/models/user");
const { forgotStore, resetStore, passwordStore, googleStore } = require("../src/middlewares/rateLimit");

useDatabase();

const EMAIL = "al@example.com";
const NEW = "N3w!Password";
const SENT = { message: "If an account exists for this email, we've sent a link to reset the password" };
const DONE = { message: "Password changed. Please log in" };
const INVALID = { message: "This link is invalid or has expired", code: "INVALID_LINK" };
const WEAK = { message: "Enter a strong password of at most 72 bytes", code: "WEAK_PASSWORD" };
const LIMITED = { message: "Too many requests. Please try again later", code: "TOO_MANY_REQUESTS" };
const SERVER = { message: "Please try again later", code: "SERVER_ERROR" };
const RESET_FIELDS = ["resetTokenHash", "resetTokenExpires", "resetEmailSentAt"];
let fetchMock, log, warn, error;

test.beforeEach(async (t) => {
    await Promise.all([forgotStore, resetStore, passwordStore, googleStore].map((store) => store.resetAll()));
    process.env.RESEND_API_KEY = "re_test";
    fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
    log = t.mock.method(console, "log", () => {});
    warn = t.mock.method(console, "warn", () => {});
    error = t.mock.method(console, "error", () => {});
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => {
        const payload = JSON.parse(idToken);
        return { getPayload: () => payload };
    });
});

test.afterEach(() => {
    process.env.NODE_ENV = "test";
    process.env.RESEND_API_KEY = "";
    process.env.FRONTEND_URL = "http://localhost:5173";
});

const forgot = (emailId = EMAIL) => request(app).post("/password/forgot").send({ emailId });
const reset = (token, newPassword = NEW) => request(app).post("/password/reset").send({ token, newPassword });
const login = (emailId = EMAIL, password = PASSWORD) => request(app).post("/login").send({ emailId, password });
const google = (email) => request(app).post("/auth/google")
    .send({ credential: JSON.stringify({ sub: "g-1", email, email_verified: true, given_name: "Al" }) });
const stored = (emailId = EMAIL) => User.findOne({ emailId }).lean();
const ago = (ms) => new Date(Date.now() - ms);
const update = (fields, emailId = EMAIL) => User.updateOne({ emailId }, fields);
const endCooldown = (emailId) => update({ resetEmailSentAt: ago(5 * 60 * 1000 + 1000) }, emailId);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const insert = async (fields) => User.collection.insertOne({ firstName: "Old", emailId: EMAIL, ...fields });

const logged = () => [log, warn, error].flatMap((mock) => mock.mock.calls)
    .map((call) => call.arguments.join(" ")).join("\n");
const resetMails = () => fetchMock.mock.calls.map((call) => JSON.parse(call.arguments[1].body))
    .filter((mail) => mail.subject === "Reset your DevMeet password");
const mailedToken = () => resetMails().at(-1).text.match(/#token=([0-9a-f]{64})/)[1];
// asks for a link and returns its token
const askToken = async (emailId = EMAIL) => {
    await forgot(emailId).expect(200);
    return mailedToken();
};
const assertRefused = async (req, body = INVALID, status = 400) => {
    const res = await req.expect(status);
    assert.deepEqual(res.body, body);
    assert.equal(res.headers["set-cookie"], undefined);
};

test("a mailed link sets a new password, verifies the email and ends every session", async () => {
    const al = await createUser("Al");
    assert.deepEqual((await forgot("  AL@Example.com ").expect(200)).body, SENT);
    assert.equal(resetMails().length, 1);
    const token = mailedToken();

    const user = await stored();
    assert.equal(user.resetTokenHash, sha256(token));
    assert.equal(JSON.stringify(user).includes(token), false);
    assert.equal(user.resetTokenExpires - user.resetEmailSentAt, 60 * 60 * 1000);
    await update({ emailVerified: false, verifyTokenHash: "x", verifyTokenExpires: new Date(), verifyEmailSentAt: new Date() });

    const res = await al.agent.post("/password/reset").send({ token, newPassword: NEW }).expect(200);
    assert.deepEqual(res.body, DONE);
    // cleared like on logout, not replaced by a new session
    const logout = await request(app).post("/logout").expect(200);
    assert.deepEqual(res.headers["set-cookie"], logout.headers["set-cookie"]);
    assert.match(res.headers["set-cookie"][0], /^token=;/);

    const after = await stored();
    assert.equal(after.emailVerified, true);
    assert.equal(after.sessionVersion, 1);
    for (const field of [...RESET_FIELDS, "verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt"]) {
        assert.equal(field in after, false, field);
    }
    await login().expect(404);
    await login(EMAIL, NEW).expect(200);
    await assertRefused(reset(token, "0ther!Password"));
    await login(EMAIL, NEW).expect(200);
});

test("a session from before the reset is refused", async () => {
    const al = await createUser("Al");
    await al.agent.get("/profile/view").expect(200);
    await reset(await askToken()).expect(200);
    await al.agent.get("/profile/view").expect(401);
});

test("the production cookie is cleared with the production options", async () => {
    await createUser("Al");
    const token = await askToken();
    process.env.NODE_ENV = "production";
    const res = await reset(token).expect(200);
    assert.match(res.headers["set-cookie"][0], /Secure/);
    assert.match(res.headers["set-cookie"][0], /SameSite=None/);
});

test("forgot answers the same for unknown accounts, cooldown and mail failure, without waiting", { timeout: 5000 }, async () => {
    await createUser("Al");
    fetchMock.mock.resetCalls();
    const answers = [await forgot("nobody@example.com"), await forgot(""), await forgot(), await forgot()];
    assert.equal(resetMails().length, 1);

    for (const failure of [
        () => new Promise(() => {}),
        async () => { throw new Error("offline al@example.com " + "ab".repeat(32)); },
        async () => Response.json({ message: "no " + EMAIL }, { status: 422 })
    ]) {
        await endCooldown();
        fetchMock.mock.mockImplementation(failure);
        answers.push(await forgot());
    }
    await new Promise(setImmediate);
    assert.equal(resetMails().length, 4);
    for (const res of answers) {
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, SENT);
    }
    const errors = error.mock.calls.map((call) => call.arguments.join(" "));
    assert.equal(errors.length, 2);
    for (const line of errors) {
        assert.match(line, /^Password reset email failed/);
        assert.doesNotMatch(line, /al@example\.com|[0-9a-f]{64}/);
    }
});

test("forgot requires a string, so operators can't be injected", async () => {
    await createUser("Al");
    for (const body of [undefined, {}, { emailId: 5 }, { emailId: [EMAIL] }, { emailId: { $ne: null } }]) {
        const res = await request(app).post("/password/forgot").send(body).expect(400);
        assert.deepEqual(res.body, { message: "emailId is required" });
    }
    assert.equal("resetTokenHash" in await stored(), false);
});

test("an account gets one mail in 5 minutes, and the new link replaces the old", async () => {
    await createUser("Al");
    const first = await askToken();
    await update({ resetEmailSentAt: ago(5 * 60 * 1000 - 5000) });
    await forgot().expect(200);
    assert.equal(resetMails().length, 1);
    assert.equal((await stored()).resetTokenHash, sha256(first));

    await endCooldown();
    const second = await askToken();
    assert.notEqual(second, first);
    await assertRefused(reset(first));
    await reset(second).expect(200);
});

test("concurrent requests send one mail", async () => {
    await createUser("Al");
    await Promise.all([forgot(), forgot(), forgot(), forgot()]);
    assert.equal(resetMails().length, 1);
});

test("of concurrent resets exactly one wins", async () => {
    await createUser("Al");
    const token = await askToken();
    const passwords = [NEW, "0ther!Password", "Th1rd!Password"];
    const results = await Promise.all(passwords.map((password) => reset(token, password)));
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 400, 400]);
    for (const [n, res] of results.entries()) {
        await login(EMAIL, passwords[n]).expect(res.status === 200 ? 200 : 404);
        if (res.status === 400) {
            assert.deepEqual(res.body, INVALID);
        }
    }
    assert.equal((await stored()).sessionVersion, 1);
});

test("a weak password is refused like on a change, and keeps the link", async () => {
    const al = await createUser("Al");
    const token = await askToken();
    const weak = [undefined, 12345678, ["a"], { $ne: null }, "weak", "Aa1!" + "a".repeat(69), "Aa1!" + "\u00e9".repeat(35)];
    for (const newPassword of weak) {
        await assertRefused(request(app).post("/password/reset").send({ token, newPassword }), WEAK);
    }
    const change = await al.agent.patch("/profile/password").send({ currentPassword: PASSWORD, newPassword: "weak" }).expect(400);
    assert.deepEqual(change.body, WEAK);
    await reset(token, "Aa1!" + "a".repeat(68)).expect(200);
});

test("malformed, unknown and expired tokens are refused, and only hex reaches the database", async (t) => {
    await createUser("Al");
    const token = await askToken();
    const before = await stored();
    const exists = t.mock.method(User, "exists");
    const hash = t.mock.method(bcrypt, "hash");

    for (const bad of [undefined, null, 5, "", "abc", "z".repeat(64), token + "0", [token], { $ne: null }]) {
        await assertRefused(request(app).post("/password/reset").send({ token: bad, newPassword: NEW }));
    }
    assert.equal(exists.mock.callCount(), 0);
    await assertRefused(reset("0".repeat(64)));
    // the hash itself is not the token
    await assertRefused(reset(before.resetTokenHash));
    assert.deepEqual(await stored(), before);

    await update({ resetTokenExpires: ago(1000) });
    await assertRefused(reset(token));
    // not even the costly hash for a link that doesn't work
    assert.equal(hash.mock.callCount(), 0);
    assert.equal((await stored()).password, before.password);
});

test("a link that expires or is replaced while hashing changes nothing", async (t) => {
    await createUser("Al");
    const hash = bcrypt.hash.bind(bcrypt);
    let meanwhile;
    t.mock.method(bcrypt, "hash", async (...args) => {
        await update(meanwhile);
        return hash(...args);
    });
    for (const change of [{ resetTokenExpires: ago(1000) }, { resetTokenHash: "0".repeat(64) }]) {
        await endCooldown();
        const token = await askToken();
        const { password } = await stored();
        meanwhile = change;
        await assertRefused(reset(token));
        assert.equal((await stored()).password, password);
    }
});

test("changing the password ends the link", async () => {
    const al = await createUser("Al");
    const token = await askToken();
    await al.agent.patch("/profile/password").send({ currentPassword: PASSWORD, newPassword: NEW }).expect(200);
    for (const field of RESET_FIELDS) {
        assert.equal(field in await stored(), false, field);
    }
    await assertRefused(reset(token, "0ther!Password"));
});

test("a Google takeover ends the link", async () => {
    await request(app).post("/signup").send({
        firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId: "al@gmail.com", password: PASSWORD, age: 25
    }).expect(200);
    const token = await askToken("al@gmail.com");
    await google("al@gmail.com").expect(200);
    for (const field of RESET_FIELDS) {
        assert.equal(field in await stored("al@gmail.com"), false, field);
    }
    await assertRefused(reset(token));
});

test("a Google-only account gets a password", async () => {
    await google("al@gmail.com").expect(200);
    await reset(await askToken("al@gmail.com")).expect(200);
    const res = await login("al@gmail.com", NEW).expect(200);
    assert.equal(res.body.hasPassword, true);
    await google("al@gmail.com").expect(200);
});

test("an unverified account becomes verified, and its verification link dies", async () => {
    await request(app).post("/signup").send({
        firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId: EMAIL, password: PASSWORD, age: 25
    }).expect(200);
    await login().expect(403);
    const verifyLink = JSON.parse(fetchMock.mock.calls[0].arguments[1].body).text.match(/\/verify-email\?token=\w+/)[0];
    await reset(await askToken()).expect(200);
    await login(EMAIL, NEW).expect(200);
    await request(app).post(verifyLink).expect(400);
});

test("accounts without an age or under 18 can reset too", async () => {
    for (const age of [undefined, 17]) {
        await User.deleteMany({});
        await insert(age === undefined ? {} : { age });
        await reset(await askToken()).expect(200);
        await login(EMAIL, NEW).expect(200);
    }
});

test("of two accounts with one address the one with the lower id is reset", async () => {
    const [older, newer] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
    await insert({ _id: newer });
    await insert({ _id: older });
    await reset(await askToken()).expect(200);
    assert.ok((await User.findById(older).lean()).password);
    assert.equal("password" in await User.findById(newer).lean(), false);
    // the cooldown is that account's: the other one is not mailed instead
    await reset(await askToken()).expect(200);
    await forgot().expect(200);
    await forgot().expect(200);
    assert.equal("resetEmailSentAt" in await User.findById(newer).lean(), false);
});

test("reset fields are in no response, and there is a partial index", async () => {
    const al = await createUser("Al");
    const token = await askToken();
    const responses = [
        await al.agent.get("/profile/view").expect(200),
        await login().expect(200),
        await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200),
        await forgot().expect(200)
    ];
    for (const res of responses) {
        assert.doesNotMatch(res.text, /resetToken|resetEmail/);
        assert.equal(res.text.includes(token), false);
    }
    const json = (await User.findOne()).toJSON();
    for (const field of RESET_FIELDS) {
        assert.equal(field in json, false, field);
    }
    const index = (await User.collection.indexes()).find((i) => i.name === "resetTokenHash_1");
    assert.deepEqual(index.partialFilterExpression, { resetTokenHash: { $type: "string" } });
});

test("database errors are a JSON 500 that logs no details", async (t) => {
    const fail = () => { throw new Error(EMAIL); };
    t.mock.method(User, "findOne", fail);
    t.mock.method(User, "exists", fail);
    await assertRefused(forgot(), SERVER, 500);
    await assertRefused(reset("ab".repeat(32)), SERVER, 500);
    assert.deepEqual(error.mock.calls.map((call) => call.arguments), [
        ["Password reset request failed: Error"], ["Password reset failed: Error"]
    ]);
});

test("the mail has the link from FRONTEND_URL, never from request headers", async () => {
    await insert({ firstName: "<b>Al&\"" });
    process.env.FRONTEND_URL = "https://devmeet.example.com//";
    await forgot().set("Host", "evil.example").set("Origin", "http://evil.example")
        .set("X-Forwarded-Host", "evil.example").expect(200);

    const [mail] = resetMails();
    assert.deepEqual(mail.to, [EMAIL]);
    assert.equal(mail.from, "DevMeet <onboarding@resend.dev>");
    const link = "https://devmeet.example.com/reset-password#token=" + mailedToken();
    assert.ok(mail.text.includes("Choose a new password: " + link));
    assert.ok(mail.html.includes(`<a href="${link}">Choose a new password</a>`));
    assert.ok(mail.text.includes('Hi <b>Al&",'));
    assert.ok(mail.html.includes("Hi &lt;b&gt;Al&amp;&quot;,"));
    for (const content of [mail.text, mail.html.replace(/&#39;/g, "'")]) {
        assert.match(content, /Someone asked to reset the DevMeet password for this account\./);
        assert.match(content, /expires in 1 hour and works once/);
        assert.match(content, /If it wasn't you, ignore this email\. Your password stays the same\./);
    }
    assert.doesNotMatch(JSON.stringify(mail), /evil/);

    process.env.FRONTEND_URL = "";
    await endCooldown();
    await forgot().expect(200);
    assert.ok(resetMails()[1].text.includes("http://localhost:5173/reset-password#token="));
});

const printed = () => log.mock.calls.map((call) => call.arguments.join(" "));

test("outside production the link is printed, with or without a key", async () => {
    await insert({});
    for (const [n, key] of ["re_test", ""].entries()) {
        process.env.RESEND_API_KEY = key;
        log.mock.resetCalls();
        await endCooldown();
        await forgot().expect(200);
        assert.equal(resetMails().length, 1);
        assert.equal(printed().length, 1, String(n));
        assert.match(printed()[0], /^Password reset link: http:\/\/localhost:5173\/reset-password#token=[0-9a-f]{64}$/);
    }
    // the printed link works
    await reset(printed()[0].split("#token=")[1]).expect(200);
});

test("addresses in .test are never mailed, only printed", async () => {
    for (const emailId of ["asha@devmeet.test", "bo@example.TEST"]) {
        await insert({ emailId: emailId.toLowerCase() });
        await forgot(emailId).expect(200);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(printed().length, 2);
});

test("production never prints the link or token", async () => {
    process.env.NODE_ENV = "production";
    await insert({});
    await insert({ emailId: "asha@devmeet.test" });
    await forgot().expect(200);
    await forgot("asha@devmeet.test").expect(200);
    assert.equal(resetMails().length, 1);
    assert.equal(logged(), "");

    // a failure that echoes the mail
    fetchMock.mock.mockImplementation(async (url, { body }) => { throw new Error(body); });
    await endCooldown();
    await forgot().expect(200);
    await new Promise(setImmediate);
    assert.equal(error.mock.callCount(), 1);
    assert.doesNotMatch(logged(), /[0-9a-f]{64}|al@example\.com/);

    error.mock.resetCalls();
    process.env.RESEND_API_KEY = "";
    await endCooldown();
    assert.deepEqual((await forgot().expect(200)).body, SENT);
    assert.equal(logged(), "RESEND_API_KEY is not set, password reset email skipped");
    assert.equal(error.mock.callCount(), 1);
});

test("forgot is limited to 10 requests an hour per IP", async () => {
    for (let n = 0; n < 9; n++) {
        await forgot("nobody@example.com").expect(200);
    }
    // bad requests count too
    await request(app).post("/password/forgot").send({}).expect(400);
    const res = await forgot().expect(429);
    assert.deepEqual(res.body, LIMITED);
    assert.match(res.headers["ratelimit-policy"], /q=10; w=3600/);
    // its own store
    await reset("0".repeat(64)).expect(400);
});

test("reset is limited to 30 requests in 15 minutes per IP", async () => {
    const results = await Promise.all(Array.from({ length: 35 }, () => reset("0".repeat(64))));
    assert.deepEqual(results.map((res) => res.status).sort(), [...Array(30).fill(400), ...Array(5).fill(429)]);
    const res = await reset("abc").expect(429);
    assert.deepEqual(res.body, LIMITED);
    assert.match(res.headers["ratelimit-policy"], /q=30; w=900/);
    await forgot().expect(200);
});
