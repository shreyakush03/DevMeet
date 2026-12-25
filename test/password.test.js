const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const { googleStore, passwordStore } = require("../src/middlewares/rateLimit");

useDatabase();

const NEW = "N3w!Password";
const WRONG = "Wr0ng!Pass1";

test.beforeEach(async (t) => {
    await passwordStore.resetAll();
    await googleStore.resetAll();
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => {
        const payload = JSON.parse(idToken);
        return { getPayload: () => payload };
    });
});

const change = (agent, body) => agent.patch("/profile/password").send(body);
const good = { currentPassword: PASSWORD, newPassword: NEW };
const login = (emailId, password, agent = request(app)) => agent.post("/login").send({ emailId, password });
const google = (agent = request(app)) => agent.post("/auth/google")
    .send({ credential: JSON.stringify({ sub: "g-1", email: "al@gmail.com", email_verified: true, given_name: "Al" }) });
const view = (cookie) => request(app).get("/profile/view").set("Cookie", cookie);
const tokenOf = (res) => res.headers["set-cookie"][0].match(/token=([^;]+)/)[1];
const stored = (id) => User.findById(id).lean();

const assertNoSecrets = (res) => assert.doesNotMatch(res.text, /"password"|sessionVersion|\$2[aby]\$/);

const assertError = async (req, status, code) => {
    const res = await req.expect(status);
    assert.equal(res.body.code, code);
    assert.equal(typeof res.body.message, "string");
    assert.equal(res.headers["set-cookie"], undefined);
    assertNoSecrets(res);
};

test("a change answers with the user and a fresh cookie, and ends the other sessions only", async () => {
    const al = await createUser("Al");
    const other = request.agent(app);
    await login(al.emailId, PASSWORD, other).expect(200);

    const res = await change(al.agent, good).expect(200);
    assert.equal(res.body.message, "Password changed");
    assert.equal(res.body.user._id, al.id);
    assert.equal(res.body.user.hasPassword, true);
    assertNoSecrets(res);
    const cookie = res.headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Max-Age=604800/);
    assert.match(cookie, /SameSite=Lax/);
    assert.equal(jwt.verify(tokenOf(res), process.env.JWT_SECRET).sessionVersion, 1);
    assert.equal((await stored(al.id)).sessionVersion, 1);

    await al.agent.get("/profile/view").expect(200);
    const rejected = await other.get("/profile/view").expect(401);
    assert.equal(rejected.text, "Error : invalid token");
    await change(other, { currentPassword: NEW, newPassword: PASSWORD }).expect(401);

    await login(al.emailId, PASSWORD).expect(404);
    const again = await login(al.emailId, NEW, other).expect(200);
    assertNoSecrets(again);
    await other.get("/profile/view").expect(200);
    await al.agent.get("/profile/view").expect(200);
});

test("the production cookie is Secure and SameSite=None", async (t) => {
    const al = await createUser("Al");
    // the agent would not send a Secure cookie back over http
    const token = await (await User.findById(al.id)).getJWT();
    process.env.NODE_ENV = "production";
    t.after(() => { process.env.NODE_ENV = "test"; });
    const res = await change(request(app), good).set("Cookie", "token=" + token).expect(200);
    assert.match(res.headers["set-cookie"][0], /Secure/);
    assert.match(res.headers["set-cookie"][0], /SameSite=None/);
});

test("every rejected body gets its code and changes nothing", async () => {
    const al = await createUser("Al");
    const before = await stored(al.id);
    const cases = [
        ["CURRENT_PASSWORD_WRONG", [{ newPassword: NEW }, ...[undefined, null, 5, ["a"], { $ne: null }, "", WRONG]
            .map((currentPassword) => ({ currentPassword, newPassword: NEW }))]],
        ["WEAK_PASSWORD", [undefined, {}, { password: NEW }, ...[undefined, 12345678, ["a"], "weak", "Aa1!" + "a".repeat(69), "Aa1!" + "\u00e9".repeat(35)]
            .map((newPassword) => ({ currentPassword: PASSWORD, newPassword }))]],
        ["SAME_PASSWORD", [{ currentPassword: PASSWORD, newPassword: PASSWORD }]]
    ];
    for (const [code, bodies] of cases) {
        await passwordStore.resetAll();
        for (const body of bodies) {
            await assertError(change(al.agent, body), 400, code);
        }
    }
    assert.deepEqual(await stored(al.id), before);
});

test("a password of exactly 72 bytes is accepted", async () => {
    const al = await createUser("Al");
    const longest = "Aa1!" + "a".repeat(68);
    await change(al.agent, { currentPassword: PASSWORD, newPassword: longest }).expect(200);
    await login(al.emailId, longest).expect(200);
});

test("tokens and users without sessionVersion keep working", async () => {
    const al = await createUser("Al");
    const legacy = "token=" + jwt.sign({ _id: al.id }, process.env.JWT_SECRET);
    assert.equal("sessionVersion" in (await stored(al.id)), false);
    await view(legacy).expect(200);
    await al.agent.get("/profile/view").expect(200);
    // a stored 0 is the same as none
    await User.updateOne({ _id: al.id }, { sessionVersion: 0 });
    await view(legacy).expect(200);
    // a token with a version the user never had
    await view("token=" + jwt.sign({ _id: al.id, sessionVersion: 1 }, process.env.JWT_SECRET)).expect(401);

    await change(al.agent, good).expect(200);
    await view(legacy).expect(401);
});

test("a Google user sets a first password without a current one, then logs in with it", async () => {
    const agent = request.agent(app);
    const first = await google(agent).expect(200);
    assert.equal(first.body.hasPassword, false);
    assertNoSecrets(first);
    assert.equal((await agent.get("/profile/view").expect(200)).body.hasPassword, false);
    assert.equal((await agent.patch("/profile/edit").send({ about: "Hi" }).expect(200)).body.info.hasPassword, false);
    const other = tokenOf(first);

    await assertError(change(agent, { newPassword: "weak" }), 400, "WEAK_PASSWORD");
    const res = await change(agent, { newPassword: NEW }).expect(200);
    assert.equal(res.body.user.hasPassword, true);
    assertNoSecrets(res);
    await agent.get("/profile/view").expect(200);
    await view("token=" + other).expect(401);

    const session = await login("al@gmail.com", NEW).expect(200);
    assert.equal(session.body.hasPassword, true);
    assert.equal((await google().expect(200)).body.hasPassword, true);
    // from now on the current one is needed
    await assertError(change(agent, { newPassword: PASSWORD }), 400, "CURRENT_PASSWORD_WRONG");
});

test("a Google takeover ends the old session, plain linking does not", async () => {
    const al = await createUser("Al");
    await User.updateOne({ _id: al.id }, { emailId: "al@gmail.com", emailKey: "al@gmail.com" });
    await google().expect(200);
    await al.agent.get("/profile/view").expect(200);
    assert.equal("sessionVersion" in (await stored(al.id)), false);

    await User.deleteMany({});
    const squatter = await createUser("Al");
    await User.updateOne({ _id: squatter.id },
        { $set: { emailId: "al@gmail.com", emailKey: "al@gmail.com", emailVerified: false } });
    const owner = request.agent(app);
    const res = await google(owner).expect(200);
    assert.equal(res.body._id, squatter.id);
    assert.equal(res.body.hasPassword, false);
    assertNoSecrets(res);
    await squatter.agent.get("/profile/view").expect(401);
    await change(squatter.agent, { newPassword: NEW }).expect(401);
    await owner.get("/profile/view").expect(200);
});

test("hasPassword is only on the user's own data", async () => {
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    const cy = await createUser("Cy");
    assert.equal((await al.agent.get("/profile/view").expect(200)).body.hasPassword, true);
    assert.equal((await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200)).body.info.hasPassword, true);
    assert.equal((await login(al.emailId, PASSWORD).expect(200)).body.hasPassword, true);

    const check = async (path) => {
        const res = await al.agent.get(path).expect(200);
        assert.ok(res.body.data.length, path);
        assert.doesNotMatch(res.text, /hasPassword/, path);
        assertNoSecrets(res);
    };
    await check("/feed");
    await bo.agent.post("/request/send/interested/" + al.id).expect(200);
    await check("/user/requests/received");
    await check("/notifications");
    await connect(cy, al);
    await check("/user/connection");
    await cy.agent.post("/chat/" + al.id).send({ text: "hi" }).expect(201);
    await check("/notifications");
    await check("/chat/" + cy.id);
});

test("of concurrent changes only one wins", async () => {
    const al = await createUser("Al");
    const passwords = [NEW, "0ther!Password", "Th1rd!Password"];
    const results = await Promise.all(passwords.map((newPassword) =>
        change(al.agent, { currentPassword: PASSWORD, newPassword })));
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 400, 400]);
    for (const [n, res] of results.entries()) {
        await login(al.emailId, passwords[n]).expect(res.status === 200 ? 200 : 404);
        if (res.status === 400) {
            assert.equal(res.body.code, "CURRENT_PASSWORD_WRONG");
        }
    }
    assert.equal((await stored(al.id)).sessionVersion, 1);
});

test("of concurrent first passwords only one wins", async () => {
    const agent = request.agent(app);
    const { body } = await google(agent).expect(200);
    const results = await Promise.all([NEW, PASSWORD].map((newPassword) => change(agent, { newPassword })));
    assert.deepEqual(results.map((res) => res.status).sort(), [200, 400]);
    assert.equal(results.find((res) => res.status === 400).body.code, "CURRENT_PASSWORD_WRONG");
    assert.equal((await stored(body._id)).sessionVersion, 1);
});

test("a password changed after the check is not overwritten", async (t) => {
    const al = await createUser("Al");
    const theirs = await bcrypt.hash("0ther!Password", 4);
    const update = User.findOneAndUpdate.bind(User);
    const mock = t.mock.method(User, "findOneAndUpdate", (...args) => {
        mock.mock.restore();
        return User.updateOne({ _id: al.id }, { password: theirs }).then(() => update(...args));
    });
    await assertError(change(al.agent, good), 400, "CURRENT_PASSWORD_WRONG");
    assert.equal((await stored(al.id)).password, theirs);
});

test("a database error is a JSON 500 that logs no details", async (t) => {
    const al = await createUser("Al");
    t.mock.method(User, "findOneAndUpdate", async () => { throw new Error("al@example.com"); });
    const log = t.mock.method(console, "error", () => {});
    await assertError(change(al.agent, good), 500, "SERVER_ERROR");
    assert.deepEqual(log.mock.calls[0].arguments, ["Password change failed: Error"]);
});

const guess = (agent) => change(agent, { currentPassword: WRONG, newPassword: NEW });

test("10 wrong current passwords block that user only, even with the right one", async () => {
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    for (let n = 0; n < 9; n++) {
        await assertError(guess(al.agent), 400, "CURRENT_PASSWORD_WRONG");
    }
    // neither validation errors nor successes count
    for (let n = 0; n < 3; n++) {
        await assertError(change(al.agent, { currentPassword: PASSWORD, newPassword: "weak" }), 400, "WEAK_PASSWORD");
        await assertError(change(al.agent, { currentPassword: PASSWORD, newPassword: PASSWORD }), 400, "SAME_PASSWORD");
    }
    await change(al.agent, good).expect(200);
    await change(al.agent, { currentPassword: NEW, newPassword: PASSWORD }).expect(200);

    await assertError(guess(al.agent), 400, "CURRENT_PASSWORD_WRONG");
    await assertError(guess(al.agent), 429, "TOO_MANY_ATTEMPTS");
    await assertError(change(al.agent, good), 429, "TOO_MANY_ATTEMPTS");
    const res = await change(al.agent, good).expect(429);
    assert.match(res.headers["ratelimit-policy"], /q=10; w=900/);
    await change(bo.agent, good).expect(200);
});

test("concurrent guesses can't exceed the limit", async () => {
    const al = await createUser("Al");
    const results = await Promise.all(Array.from({ length: 25 }, () => guess(al.agent)));
    assert.deepEqual(results.map((res) => res.status).sort(), [...Array(10).fill(400), ...Array(15).fill(429)]);
    await assertError(guess(al.agent), 429, "TOO_MANY_ATTEMPTS");
});
