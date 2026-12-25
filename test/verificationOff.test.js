const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser } = require("./helpers");
const User = require("../src/models/user");
const { resendStore } = require("../src/middlewares/rateLimit");

useDatabase();

const EMAIL = "al@example.com";
const DUPLICATE = "ERROR : An account with this emailId already exists";
const OFF = { message: "Account created. You can now log in", verificationRequired: false };
let fetchMock, log;

test.beforeEach(async (t) => {
    await resendStore.resetAll();
    process.env.REQUIRE_EMAIL_VERIFICATION = "";
    process.env.RESEND_API_KEY = "re_test";
    fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
    log = t.mock.method(console, "log", () => {});
});

test.afterEach(() => {
    process.env.REQUIRE_EMAIL_VERIFICATION = "true";
    process.env.RESEND_API_KEY = "";
});

const switchOn = () => { process.env.REQUIRE_EMAIL_VERIFICATION = "true"; };
const signup = (emailId = EMAIL) => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId, password: PASSWORD, age: 25 });
const login = (emailId = EMAIL) => request(app).post("/login").send({ emailId, password: PASSWORD });
const resend = () => request(app).post("/verify-email/resend").send({ emailId: EMAIL });
const stored = () => User.findOne({ emailId: EMAIL }).lean();

test("signup stores an unverified account without a token and sends nothing, and login works", async () => {
    assert.deepEqual((await signup().expect(200)).body, OFF);
    const user = await stored();
    assert.equal(user.emailVerified, false);
    for (const field of ["verifyTokenHash", "verifyTokenExpires", "verifyEmailSentAt"]) {
        assert.equal(field in user, false, field);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(log.mock.callCount(), 0);

    const session = await login().expect(200);
    assert.ok(session.headers["set-cookie"]);
    assert.equal(session.body.emailVerified, false);
});

test("only exactly \"true\" switches verification on", async () => {
    let n = 0;
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) {
        if (value === undefined) {
            delete process.env.REQUIRE_EMAIL_VERIFICATION;
        } else {
            process.env.REQUIRE_EMAIL_VERIFICATION = value;
        }
        assert.deepEqual((await signup(`al${n++}@example.com`).expect(200)).body, OFF, String(value));
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    switchOn();
    assert.equal((await signup().expect(200)).body.verificationRequired, true);
});

test("unverified users are in the feed and can be sent requests", async () => {
    const me = await createUser("Me");
    await signup().expect(200);
    const { _id } = await stored();

    assert.deepEqual((await me.agent.get("/feed").expect(200)).body.data.map((u) => u._id), [String(_id)]);
    await me.agent.post("/request/send/interested/" + _id).expect(200);
});

test("an expired signup is never replaced", async () => {
    switchOn();
    await signup().expect(200);
    await User.updateOne({}, { verifyTokenExpires: new Date(Date.now() - 1000) });
    const before = await stored();

    process.env.REQUIRE_EMAIL_VERIFICATION = "";
    const res = await signup().expect(400);
    assert.equal(res.text, DUPLICATE);
    assert.deepEqual(await stored(), before);
});

test("resend answers as usual but sends and changes nothing", async () => {
    await signup().expect(200);
    const before = await stored();
    const res = await resend().expect(200);
    assert.deepEqual(res.body, { message: "If this account needs verification, a new link has been sent" });
    await request(app).post("/verify-email/resend").send({}).expect(400);
    assert.deepEqual(await stored(), before);
    assert.equal(fetchMock.mock.callCount(), 0);
});

test("switching on later: accounts from before are kept and can request a link", async () => {
    await signup().expect(200);
    const { _id } = await stored();
    switchOn();

    assert.equal((await login().expect(403)).body.code, "EMAIL_NOT_VERIFIED");
    assert.equal((await signup().expect(400)).text, DUPLICATE);
    await resend().expect(200);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(String((await stored())._id), String(_id));
});
