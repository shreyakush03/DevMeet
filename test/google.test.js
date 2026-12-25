const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser } = require("./helpers");
const User = require("../src/models/user");
const { googleStore, signupStore } = require("../src/middlewares/rateLimit");

useDatabase();

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const FAILED = { message: "Google login failed" };
const realVerify = OAuth2Client.prototype.verifyIdToken;
let logs;

const claims = (extra) => ({
    sub: "g-1", email: "al@gmail.com", email_verified: true,
    given_name: "Al", family_name: "Smith", picture: "https://img.test/al.png", ...extra
});

// by default the "token" is the claims as JSON, so that each request brings its own
let verify;
test.beforeEach(async (t) => {
    await googleStore.resetAll();
    await signupStore.resetAll();
    process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
    verify = t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => {
        const payload = JSON.parse(idToken);
        return { getPayload: () => payload };
    });
    logs = ["log", "warn", "error"].map((name) => t.mock.method(console, name, () => {}));
});

const logged = () => logs.flatMap((log) => log.mock.calls).map((call) => call.arguments.join(" ")).join("\n");
const post = (body) => request(app).post("/auth/google").send(body);
const google = (extra) => post({ credential: JSON.stringify(claims(extra)) });
const signup = (emailId, password = PASSWORD) => request(app).post("/signup")
    .send({ firstName: "Old", lastName: "Name", username: uniqueUsername(), emailId, password, age: 25 });
const login = (emailId, password = PASSWORD) => request(app).post("/login").send({ emailId, password });
const stored = () => User.find().lean();

// as saved before emailKey and verification existed
const insertLegacy = async (emailId, extra) => User.collection.insertOne({
    firstName: "Old", emailId, password: await bcrypt.hash(PASSWORD, 4), ...extra
});

const assertNoSecrets = (body) => {
    for (const field of ["password", "sessionVersion", "googleId", "emailKey", "verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt"]) {
        assert.equal(field in body, false, field);
    }
};

test("a new user is created, logged in, and sent no email", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    const res = await google({ email: "AL@Gmail.com" }).expect(200);
    assertNoSecrets(res.body);
    assert.equal(res.body.emailId, "al@gmail.com");
    assert.equal(res.body.firstName, "Al");
    assert.equal(res.body.lastName, "Smith");
    assert.equal(res.body.photoUrl, "https://img.test/al.png");
    assert.equal(res.body.emailVerified, true);

    const [user] = await stored();
    assert.equal(user.googleId, "g-1");
    assert.equal(user.emailKey, "al@gmail.com");
    assert.equal("password" in user, false);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.deepEqual(verify.mock.calls[0].arguments[0].audience, CLIENT_ID);

    const cookie = res.headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Max-Age=604800/);
    assert.match(cookie, /SameSite=Lax/);
    assert.doesNotMatch(cookie, /Secure/);
    const view = await request(app).get("/profile/view").set("Cookie", cookie).expect(200);
    assert.equal(view.body._id, res.body._id);
    assertNoSecrets(view.body);
});

test("production cookies are Secure and SameSite=None", async (t) => {
    process.env.NODE_ENV = "production";
    t.after(() => { process.env.NODE_ENV = "test"; });
    const cookie = (await google().expect(200)).headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=None/);
});

test("a returning user is found by Google id, even with a new Google email", async () => {
    const first = await google().expect(200);
    const again = await google({ email: "new@other.test", given_name: "Changed" }).expect(200);
    assert.equal(again.body._id, first.body._id);
    assert.equal(again.body.emailId, "al@gmail.com");
    assert.equal(again.body.firstName, "Al");
    assert.ok(again.headers["set-cookie"]);
    assert.equal(await User.countDocuments(), 1);
});

test("without GOOGLE_CLIENT_ID the answer is 503", async () => {
    for (const value of ["", undefined]) {
        if (value === undefined) {
            delete process.env.GOOGLE_CLIENT_ID;
        } else {
            process.env.GOOGLE_CLIENT_ID = value;
        }
        const res = await google().expect(503);
        assert.deepEqual(res.body, { message: "Google login is not configured" });
    }
    assert.equal(verify.mock.callCount(), 0);
});

test("the credential must be a non-empty string", async () => {
    for (const body of [undefined, {}, { credential: "" }, { credential: 5 }, { credential: ["a"] }, { credential: { $ne: null } }]) {
        await post(body).expect(400);
    }
    // a cross-site form can't send JSON, so it gets nowhere
    await request(app).post("/auth/google").type("form").send({ credential: JSON.stringify(claims()) }).expect(400);
    assert.equal(verify.mock.callCount(), 0);
});

test("a failed verification is a generic 401 and logs nothing of the token", async () => {
    for (const message of ["Invalid token signature: secret-token al@gmail.com", "Failed to retrieve verification certificates: al@gmail.com"]) {
        verify.mock.mockImplementation(async () => { throw new Error(message); });
        const res = await post({ credential: "secret-token" }).expect(401);
        assert.deepEqual(res.body, FAILED);
        assert.equal(res.headers["set-cookie"], undefined);
    }
    assert.equal(logged(), "Google login failed: could not retrieve Google's certificates");
});

test("sub, email and a verified email are required", async () => {
    const bad = [
        { sub: undefined }, { sub: "" }, { sub: 5 }, { email: undefined }, { email: ["al@gmail.com"] },
        { email: "nonsense" }, { email_verified: false }, { email_verified: "true" }, { email_verified: undefined }
    ];
    for (const extra of bad) {
        assert.deepEqual((await google(extra).expect(401)).body, FAILED);
    }
    assert.equal(await User.countDocuments(), 0);
});

test("only Gmail and Workspace addresses can sign up or link", async () => {
    await insertLegacy("al@example.com");
    for (const extra of [{ email: "al@example.com" }, { email: "al@example.com", hd: "" }, { email: "al@gmail.com.evil.test" }]) {
        const res = await google(extra).expect(403);
        assert.match(res.body.message, /sign up with email and password/);
        assert.equal(res.headers["set-cookie"], undefined);
    }
    assert.equal("googleId" in (await stored())[0], false);

    await google({ email: "al@example.com", hd: "example.com" }).expect(200);
    await google({ sub: "g-2", email: "bo@googlemail.com" }).expect(200);
    assert.equal(await User.countDocuments(), 2);
});

test("Gmail aliases map to one account", async () => {
    await signup("j.doe+dev@googlemail.com").expect(200);
    const res = await google({ email: "jdoe@gmail.com" }).expect(200);
    assert.equal(res.body.emailId, "j.doe+dev@googlemail.com");
    assert.equal(await User.countDocuments(), 1);
});

test("signup for an inbox of a Google user gets the duplicate 400", async () => {
    await google().expect(200);
    for (const emailId of ["al@gmail.com", "a.l+x@googlemail.com"]) {
        const res = await signup(emailId).expect(400);
        assert.equal(res.text, "ERROR : An account with this emailId already exists");
    }
    assert.equal(await User.countDocuments(), 1);
});

test("an unverified account is taken over and its password stops working", async (t) => {
    process.env.RESEND_API_KEY = "re_test";
    t.after(() => { process.env.RESEND_API_KEY = ""; });
    const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    await signup("al@gmail.com").expect(200);
    const link = new URL(JSON.parse(fetchMock.mock.calls[0].arguments[1].body).text.match(/http\S+/)[0]);
    await User.updateOne({}, { photoUrl: "https://img.test/squatter.png" });
    const [before] = await stored();

    const res = await google({ family_name: undefined, picture: undefined }).expect(200);
    assert.equal(res.body._id, String(before._id));
    assert.equal(res.body.firstName, "Al");
    assertNoSecrets(res.body);

    const [user] = await stored();
    assert.equal(user.googleId, "g-1");
    assert.equal(user.emailVerified, true);
    for (const field of ["password", "lastName", "photoUrl", "verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt"]) {
        assert.equal(field in user, false, field);
    }
    await login("al@gmail.com").expect(404);
    await request(app).post(link.pathname + link.search).expect(400);
});

for (const [name, extra] of [["verified", { emailVerified: true }], ["legacy", {}]]) {
    test(`a ${name} account is linked and keeps password and profile`, async () => {
        await insertLegacy("al@gmail.com", { lastName: "Kept", photoUrl: "https://img.test/own.png", ...extra });
        const res = await google().expect(200);
        assert.equal(res.body.firstName, "Old");
        assert.equal(res.body.lastName, "Kept");
        assert.equal(res.body.photoUrl, "https://img.test/own.png");
        assert.equal(res.body.emailVerified, true);
        assertNoSecrets(res.body);
        assert.equal((await stored())[0].googleId, "g-1");
        const session = await login("al@gmail.com").expect(200);
        assertNoSecrets(session.body);
    });
}

test("linking fills an empty photo", async () => {
    await insertLegacy("al@gmail.com", { photoUrl: "" });
    assert.equal((await google().expect(200)).body.photoUrl, "https://img.test/al.png");
});

test("duplicate legacy accounts and another Google id give 409 and change nothing", async () => {
    const assert409 = async (extra) => {
        const before = await stored();
        const res = await google(extra).expect(409);
        assert.ok(res.body.message);
        assert.equal(res.headers["set-cookie"], undefined);
        assert.deepEqual(await stored(), before);
    };

    await insertLegacy("al@gmail.com");
    await insertLegacy("a.l@gmail.com", { emailVerified: false });
    await assert409();

    await User.deleteMany({});
    await google().expect(200);
    await assert409({ sub: "g-2" });
});

test("concurrent first logins create one user and all succeed", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => google()));
    assert.deepEqual(results.map((r) => r.status), Array(8).fill(200));
    assert.equal(new Set(results.map((r) => r.body._id)).size, 1);
    assert.equal(await User.countDocuments(), 1);
});

for (const [name, extra] of [["unverified", { emailVerified: false }], ["verified", { emailVerified: true }]]) {
    test(`concurrent first logins to an ${name} account all succeed`, async () => {
        await insertLegacy("al@gmail.com", extra);
        const results = await Promise.all(Array.from({ length: 6 }, () => google()));
        assert.deepEqual(results.map((r) => r.status), Array(6).fill(200));
        assert.equal(await User.countDocuments(), 1);
    });
}

test("two Google ids for one inbox at once: one wins, one gets 409", async () => {
    const results = await Promise.all([google(), google({ sub: "g-2" })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await User.countDocuments(), 1);
});

test("an account that changes during a takeover is resolved again", async (t) => {
    await insertLegacy("al@gmail.com", { emailVerified: false });
    const update = User.findOneAndUpdate.bind(User);
    const mock = t.mock.method(User, "findOneAndUpdate", (...args) => {
        mock.mock.restore();
        // the owner of the link verifies just before the takeover
        return User.updateOne({}, { emailVerified: true }).then(() => update(...args));
    });
    await google().expect(200);
    await login("al@gmail.com").expect(200);
});

test("an update that keeps failing gives 409 after one retry", async (t) => {
    await insertLegacy("al@gmail.com");
    const mock = t.mock.method(User, "findOneAndUpdate", async () => null);
    await google().expect(409);
    assert.equal(mock.mock.callCount(), 2);
});

test("a database error is a 500 that logs no personal data", async (t) => {
    t.mock.method(User, "findOne", async () => { throw new Error("al@gmail.com"); });
    await google().expect(500);
    assert.equal(logged(), "Google login failed: Error");
});

test("names are trimmed, cut and filled in; only https photos are used", async () => {
    const cases = [
        [{ given_name: "  " + "a".repeat(40) + " " }, "a".repeat(30)],
        [{ given_name: "a".repeat(29) + "\u{1F600}" }, "a".repeat(29)],
        [{ given_name: "   ", name: " Full Name " }, "Full Name"],
        [{ given_name: undefined, name: undefined, email: "local.part@gmail.com" }, "local.part"],
        [{ given_name: 7, name: {}, email: "b".repeat(40) + "@gmail.com" }, "b".repeat(30)]
    ];
    for (const [extra, firstName] of cases) {
        await User.deleteMany({});
        const res = await google({ family_name: undefined, picture: "http://img.test/a.png", ...extra }).expect(200);
        assert.equal(res.body.firstName, firstName);
        assert.equal("lastName" in res.body, false);
        assert.equal("photoUrl" in res.body, false);
    }
});

test("a user without a password can't log in with one, can edit, and can set one", async () => {
    const cookie = (await google().expect(200)).headers["set-cookie"];
    for (const password of [PASSWORD, ""]) {
        const res = await login("al@gmail.com", password).expect(404);
        assert.equal(res.text, "Error : Invalid credentials");
    }
    await request(app).patch("/profile/edit").set("Cookie", cookie).send({ about: "Hi" }).expect(200);
    await request(app).patch("/profile/edit").set("Cookie", cookie).send({ googleId: "g-2" }).expect(400);
    await request(app).patch("/profile/password").set("Cookie", cookie).send({ newPassword: PASSWORD }).expect(200);
    await login("al@gmail.com").expect(200);
    await google().expect(200);
});

test("a password is still required without a Google id", async () => {
    await assert.rejects(User.create({ firstName: "Al", emailId: "al@example.com" }), /password/);
});

test("there is a unique partial index on googleId, and other users don't collide", async () => {
    await createUser("One");
    await createUser("Two");
    const index = (await User.collection.indexes()).find((i) => i.name === "googleId_1");
    assert.equal(index.unique, true);
    assert.deepEqual(index.partialFilterExpression, { googleId: { $type: "string" } });
});

test("60 requests per 15 minutes per IP, separate from the signup limit", async (t) => {
    process.env.SIGNUP_LIMIT = "1";
    t.after(() => { process.env.SIGNUP_LIMIT = "1000"; });
    for (let n = 0; n < 60; n++) {
        await google({ sub: "g-" + n, email: `al${n % 3}x${n}@gmail.com` }).expect(200);
    }
    const res = await google().expect(429);
    assert.match(res.text, /Too many requests/);
    assert.match(res.headers["ratelimit-policy"], /w=900/);
    await signup("new@example.com").expect(200);
});

// the real verification, with only the download of Google's certificates replaced
const keys = () => crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

test("real verification accepts only a valid Google token for this app", async (t) => {
    verify.mock.restore();
    assert.equal(OAuth2Client.prototype.verifyIdToken, realVerify);
    const google = keys();
    const other = keys();
    const certs = t.mock.method(OAuth2Client.prototype, "getFederatedSignonCertsAsync",
        async () => ({ certs: { key1: google.publicKey } }));

    const now = Math.floor(Date.now() / 1000);
    const sign = (extra, key = google.privateKey, options) => jwt.sign(
        { iss: "https://accounts.google.com", aud: CLIENT_ID, iat: now, exp: now + 3600, ...claims(), ...extra },
        key, { algorithm: "RS256", keyid: "key1", ...options });

    const rejected = {
        "wrong audience": sign({ aud: "another-app.apps.googleusercontent.com" }),
        "wrong issuer": sign({ iss: "https://evil.test" }),
        "expired": sign({ iat: now - 7200, exp: now - 3600 }),
        "wrong signature": sign({}, other.privateKey),
        "unknown key": sign({}, google.privateKey, { keyid: "key2" }),
        "shared secret": sign({}, google.publicKey.replace(/-/g, ""), { algorithm: "HS256" }),
        "unsigned": sign({}, null, { algorithm: "none" }),
        "not a token": "garbage"
    };
    for (const [name, credential] of Object.entries(rejected)) {
        const res = await post({ credential }).expect(401);
        assert.deepEqual(res.body, FAILED, name);
    }
    assert.equal(await User.countDocuments(), 0);
    assert.equal(logged(), "");

    for (const iss of ["https://accounts.google.com", "accounts.google.com"]) {
        const res = await post({ credential: sign({ iss }) }).expect(200);
        assert.equal(res.body.emailId, "al@gmail.com");
        assert.ok(res.headers["set-cookie"]);
    }
    assert.ok(certs.mock.callCount() > 0);
});
